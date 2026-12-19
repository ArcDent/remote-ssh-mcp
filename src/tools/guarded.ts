import { createHash, randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { redact } from "../output.js";
import type { Conn, SshResult } from "../ssh.js";
import { runRaw, sh, shQuote, type ToolExtra } from "./common.js";

export interface Access { sudo?: boolean; pswd?: string; extra?: ToolExtra }
export interface GuardedChange {
  /** 只做检查、把要用的文件放进 $d；失败就结束，主机没有改动。 */
  prepare: string;
  /** 让改动生效并检查结果；失败就还原。 */
  apply: string;
  /** 撤销 apply。 */
  undo: string;
  /** 登录成功后才跑，例如把规则写进文件。 */
  commit?: string;
  /** prepare 的标准输入。 */
  stdin?: string;
  /** 从本机新建连接验证：通过返回 null，否则返回原因。 */
  verify: () => Promise<string | null>;
}

export const ROOT = `PATH=$PATH:/usr/sbin:/sbin
[ "$(id -u)" = 0 ] || { echo '需要 root 权限，请传 sudo: true。' >&2; exit 1; }`;

/** 拒绝把基于旧内容算出的修改覆盖到别人刚写过的文件上。before 不传，表示读的时候还没有这个文件。 */
export function checkFile(path: string, before?: string) {
  const p = shQuote(path);
  const same = before === undefined ? `[ ! -e ${p} ]` :
    `[ "$(sha256sum < ${p} | cut -d' ' -f1)" = ${createHash("sha256").update(before).digest("hex")} ]`;
  return `${same} || { echo ${shQuote(`${path} 刚被别的操作改过，请重试。重试还报这条，就是文件里有非 UTF-8 的字符。`)} >&2; exit 1; }`;
}

// 共用同名的定时器，只能启动自己的还原。停 service 会打断正在执行的还原。
const restore = `if [ ! -d "$d" ]; then r=5
elif [ ! -e "$d/pending" ]; then r=6
else systemctl start mcp-undo.service; r=$?; systemctl stop mcp-undo.timer 2>/dev/null; fi`;
const incomplete = "还原失败，需要检查主机：还原没有做完。";
const uncertain = "没能确认是否还原：主机会在 300 秒内自己还原，期间不要重启它。";
const interrupted = (r: SshResult) => r.code === null || r.code === 255 || r.cancelled || r.timedOut || r.remoteTimedOut;
const reason = (r: SshResult) => r.cancelled ? "调用已取消。" : r.timedOut || r.remoteTimedOut ? "连接超时。" :
  redact(r.stderr.trim() || r.stdout.trim() || `命令退出码 ${r.code}。`);

/** 先在主机上挂好定时还原，再改，登录成功才取消还原。四段脚本里都能用 $d，它是主机上的一次性目录。 */
export async function guardedChange(host: string, c: GuardedChange, access: Access): Promise<{ out: string } | { error: string }> {
  const init = `${ROOT}\nd=${shQuote(`/run/mcp-undo.${randomBytes(4).toString("hex")}`)}`;
  const first = await runRaw(host, sh(`${init}
set -e
mkdir -m 700 "$d"
trap 'rm -rf "$d"' EXIT
cat > "$d/undo.sh" <<MCP_PATH
rm "$d/pending" 2>/dev/null || exit 0
d="$d"
MCP_PATH
cat >> "$d/undo.sh" <<'MCP_UNDO'
PATH=$PATH:/usr/sbin:/sbin
# 客户端断开后，改动可能还在往下跑。等它停下再还原，否则它会盖掉还原的结果。
exec 9> "$d/lock"; flock -w 30 9
set -e
${c.undo}
rm -rf "$d"
MCP_UNDO
# 先占住这个单元名再检查，检查和改动之间就插不进别的调用。
systemd-run -q --collect --unit=mcp-undo --service-type=oneshot --on-active=300 --timer-property=AccuracySec=1s /bin/sh "$d/undo.sh" || {
  echo '挂不上定时还原，请检查 systemd 或等上一次改动结束再试。' >&2; exit 1;
}
trap 'systemctl stop mcp-undo.timer 2>/dev/null; rm -rf "$d"' EXIT
${c.prepare}
# 有了标记，还原才会动手。
: > "$d/pending"
trap - EXIT
set +e
(set -e
flock 9; [ -e "$d/pending" ]
${c.apply}
) 9> "$d/lock" >&2
if [ $? -ne 0 ]; then
  ${restore}
  case $r in 0|5) exit 41;; 6) exit 42;; esac
  exit 43
fi`), { ...access, stdin: c.stdin });

  const rollback = async (why: string) => {
    const r = await runRaw(host, sh(`${init}\n${restore}\nexit "$r"`), { sudo: access.sudo, pswd: access.pswd });
    // 第一次调用中途断开时，它可能还在主机上往下跑，没有目录或标记说明不了什么。
    const state = interrupted(r) || ((r.code === 5 || r.code === 6) && interrupted(first)) ? uncertain :
      r.code === 0 || r.code === 5 ? "已还原。" : r.code === 6 ? incomplete : `还原失败，需要检查主机：${reason(r)}`;
    return { error: `${why}\n${state}` };
  };
  if (interrupted(first)) return rollback(reason(first));
  if (first.code === 40) return { out: "主机没有改动。" };
  if (first.code === 42) return { error: `${reason(first)}\n${incomplete}` };
  if (first.code === 43) return { error: `还原失败，需要检查主机：${reason(first)}` };
  if (first.code !== 0) return { error: `${reason(first)}\n${first.code === 41 ? "已还原。" : "主机没有改动。"}` };
  const why = await c.verify().catch((e: Error) => redact(e.message));
  if (why !== null) return rollback(why);

  // 提交和定时还原只能有一方删掉标记，另一方不能再碰配置。
  const committed = await runRaw(host, sh(`${init}
rm "$d/pending" 2>/dev/null || { [ -d "$d" ] && exit 6; exit 44; }
trap 'set +e; systemctl stop mcp-undo.timer 2>/dev/null; rm -rf "$d"' EXIT
set -e
${c.commit ?? ":"}`), access);
  if (committed.code === 44) return { error: "登录验证超过了定时还原期限，请重试。已还原。" };
  if (committed.code === 6) return { error: incomplete };
  if (interrupted(committed)) return { error: "没能确认改动有没有保留下来：没保留的话，主机会在 300 秒内自己还原。请过 5 分钟再查看。" };
  if (committed.code !== 0) return { error: `改动已经生效，登录也成功，但最后一步没做完，请检查主机：${reason(committed)}` };
  return { out: redact(committed.stdout.trim()) };
}

/** 新建连接登录一次，最多试 3 次；能登录返回 null，否则返回原因。 */
export async function canLogin(host: string, conn: Conn, extra?: ToolExtra, interval = 3000): Promise<string | null> {
  for (let i = 1; ; i++) {
    const r = await runRaw(host, "true", { conn, timeoutS: 15, extra });
    if (r.code === 0) return null;
    if (i === 3 || r.cancelled || /Permission denied|Host key verification failed/.test(r.stderr + r.stdout)) return reason(r);
    await sleep(interval);
  }
}
