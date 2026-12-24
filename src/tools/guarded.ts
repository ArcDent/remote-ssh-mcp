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
  /** 撤销 apply 和 commit，失败后会从头重跑。 */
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
elif ! systemctl show mcp-undo.service -p ExecStart | grep -Fq "$d/undo.sh"; then
  echo '找不到本次改动的还原服务'; exit 45
else
  msg=$(systemctl start mcp-undo.service 2>&1)
  if [ -d "$d" ]; then
    echo "\${msg:-还原服务执行后快照仍在}"; r=6
    # 定时器已经到过点就不会再来一次。
    systemctl is-active --quiet mcp-undo.timer || exit 45
  else systemctl stop mcp-undo.timer 2>/dev/null; r=0; fi
fi`;
function incomplete(r: SshResult) {
  const why = (redact(r.stdout.trim()) || reason(r)).replace(/[。.]$/, "");
  return r.code === 45 ? `还原没有做完，主机也不会再自动还原，请马上检查主机：${why}。` :
    `还原没有做完：${why}。主机会在 300 秒内再还原一次，请过 5 分钟再检查主机。`;
}
const uncertain = "没能确认是否还原：主机会在 300 秒内自己还原，期间不要重启它。";
const interrupted = (r: SshResult) => r.code === null || r.code === 255 || r.cancelled || r.timedOut || r.remoteTimedOut;
export const reason = (r: SshResult) => r.cancelled ? "调用已取消。" : r.timedOut || r.remoteTimedOut ? "连接超时。" :
  redact(r.stderr.trim() || r.stdout.trim() || `命令退出码 ${r.code}。`);

// 子进程退出就放锁，不能拿着锁等还原。用 $? 判断，接 || 会让子进程里的 set -e 失效。
const locked = (script: string) => `(set -e
flock 9
[ -e "$d/pending" ] || { echo '登录验证超过了定时还原期限，请重试。' >&2; exit 1; }
${script}
) 9> "$d/lock"
if [ $? -ne 0 ]; then
  ${restore}
  [ "$r" = 6 ] && exit 43
  exit 41
fi`;
function failure(r: SshResult, prefix = "") {
  const state = r.code === 41 ? "已还原。" : r.code === 43 || r.code === 45 ? incomplete(r) :
    prefix ? uncertain : "主机没有改动。";
  return { error: `${prefix}${reason(r)}\n${state}` };
}

/** 先在主机上挂好定时还原，再改，登录成功才取消还原。四段脚本里都能用 $d，它是主机上的一次性目录。 */
export async function guardedChange(host: string, c: GuardedChange, access: Access): Promise<{ out: string; unchanged?: boolean } | { error: string }> {
  const init = `${ROOT}\nd=${shQuote(`/run/mcp-undo.${randomBytes(4).toString("hex")}`)}`;
  const first = await runRaw(host, sh(`${init}
set -e
mkdir -m 700 "$d"
trap 'rm -rf "$d"' EXIT
cat > "$d/undo.sh" <<MCP_PATH
d="$d"
MCP_PATH
cat >> "$d/undo.sh" <<'MCP_UNDO'
PATH=$PATH:/usr/sbin:/sbin
# 客户端断开后，改动可能还在往下跑。等它停下再还原，否则它会盖掉还原的结果。
set -e
exec 9> "$d/lock"
flock 9
if [ -e "$d/pending" ]; then mv "$d/pending" "$d/undoing"
elif [ ! -e "$d/undoing" ]; then exit 0; fi
${c.undo}
rm -rf "$d"
MCP_UNDO
# 先占住这个单元名再检查，检查和改动之间就插不进别的调用。
systemd-run -q --collect --unit=mcp-undo --service-type=oneshot --on-active=300 --timer-property=AccuracySec=1s /bin/sh "$d/undo.sh" || {
  echo '挂不上定时还原，请检查 systemd 或等上一次改动结束再试。' >&2; exit 1;
}
cleanup() { systemctl stop mcp-undo.timer 2>/dev/null || :; rm -rf "$d"; }
trap cleanup EXIT
${c.prepare}
# 有了标记，还原才会动手。
: > "$d/pending"
trap - EXIT
set +e
${locked(c.apply)}`), { ...access, stdin: c.stdin });

  const rollback = async (why: string) => {
    const r = await runRaw(host, sh(`${init}\n${restore}\nexit "$r"`), { sudo: access.sudo, pswd: access.pswd });
    // 第一次调用中途断开时，它可能还在主机上往下跑，没有目录或标记说明不了什么。
    const state = interrupted(r) || ((r.code === 5 || r.code === 6) && interrupted(first)) ? uncertain :
      r.code === 0 || r.code === 5 ? "已还原。" : incomplete(r);
    return { error: `${why}\n${state}` };
  };
  if (interrupted(first)) return rollback(reason(first));
  if (first.code === 40) return { out: "主机没有改动。", unchanged: true };
  if (first.code !== 0) return failure(first);
  const why = await c.verify().catch((e: Error) => redact(e.message));
  if (why !== null) return rollback(why);

  const committed = await runRaw(host, sh(`${init}
[ -d "$d" ] || exit 44
${locked(`${c.commit ?? ":"}
rm "$d/pending"
systemctl stop mcp-undo.timer 2>/dev/null || :
rm -rf "$d" || :`)}`), access);
  if (committed.code === 44) return { error: "登录验证超过了定时还原期限，请重试。已还原。" };
  if (interrupted(committed)) return { error: "没能确认改动有没有保留下来：没保留的话，主机会在 300 秒内自己还原。请过 5 分钟再查看。" };
  if (committed.code !== 0) return failure(committed, "最后一步没做完：");
  return { out: redact((first.stdout + committed.stdout).trim()) };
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
