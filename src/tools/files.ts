import { createHash } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { checkCommand } from "../guard.js";
import { formatResult, REDACTED, text } from "../output.js";
import { type Conn, KILL_GRACE_S } from "../ssh.js";
import { connArg, hostArg, runRaw, sh, shQuote, sudoArgs, type ToolExtra, type ToolFilter } from "./common.js";

const pathArg = z.string().min(1).describe("远端绝对路径");
export const editsArg = z.array(z.object({ old: z.string().min(1), new: z.string(), all: z.boolean().optional() })).min(1).optional()
  .describe("代替 content：把每个 old 换成 new。old 必须在文件里刚好出现一次，要全部替换就加 all: true");
type Edits = NonNullable<z.infer<typeof editsArg>>;
const AFTER_S = 300;

/**
 * `bk <path> <tag> [name]` 把文件复制（目录则打成 tar 包）到 $HOME/ops-backups/<YYYYMMDD>-<tag>/[name]，
 * 不会覆盖之前的备份；旁边再写一个 `<name>.sha256`，在该目录里可直接用 `sha256sum -c` 校验。
 */
export const BACKUP_FN = `
bk() {
  dir="$HOME/ops-backups/$(date +%Y%m%d)-$2"; mkdir -p "$dir" || return 1
  name=\${3:-$(basename "$1")}; [ -d "$1" ] && name="$name.tar.gz"
  dst="$dir/$name"; n=1
  while [ -e "$dst" ] || [ -e "$dst.sha256" ]; do dst="$dir/$name.$(date +%H%M%S)-$n"; n=$((n+1)); done
  if [ -d "$1" ]; then tar czf "$dst" -C "$(dirname "$1")" "$(basename "$1")" || return 1
  else cp -p "$1" "$dst" || return 1; fi
  (cd "$dir" && sha256sum "$(basename "$dst")" > "$(basename "$dst").sha256") || return 1
  echo "backup: $dst"
  echo "sha256: $(cut -d' ' -f1 "$dst.sha256")"
}`;

export function registerFiles(server: McpServer, on: ToolFilter): void {
  if (on("file_write")) server.registerTool(
    "file_write",
    {
      description:
        "把 content 原样写进远端文件（不用转义），或用 edits 改其中几处。overwrite 和 edits 先把旧文件备份到 " +
        "~/ops-backups/<date>-auto/，再原子替换，保留权限和属主；append 追加到文件末尾，create 只新建文件。",
      inputSchema: {
        host: hostArg,
        path: pathArg,
        content: z.string().optional(),
        expect_sha: z.string().regex(/^[0-9a-f]{64}$/).optional().describe("供配套插件用：文件现在的 sha256 和它一致才覆盖"),
        edits: editsArg,
        after: z.string().optional().describe("写完后在主机上跑的命令，如 nginx -t && systemctl reload nginx；失败就放回原文件再跑一次，最多跑 300 秒。会断开登录的改动（sshd、防火墙）不要用它"),
        mode: z.enum(["overwrite", "append", "create"]).default("overwrite"),
        backup: z.boolean().default(true).describe("覆盖前先备份"),
        ...sudoArgs,
        conn: connArg,
      },
    },
    ({ host, path, content, expect_sha: expectSha, edits, mode, backup, sudo, pswd, conn, after }, extra) => {
      if (expectSha !== undefined && (content === undefined || edits !== undefined || mode !== "overwrite")) {
        return text("expect_sha 只能在整份覆盖时用。", true);
      }
      if (after !== undefined) {
        if (mode === "append") return text("after 不能和 mode append 一起用。", true);
        const refusal = checkCommand(after, undefined, false, on("reboot"));
        if (refusal) return text(refusal, true);
      }
      if ((content === undefined) === (edits === undefined)) return text("content 和 edits 必须且只能传一个。", true);
      if (edits) {
        if (mode !== "overwrite") return text(`edits 不能和 mode ${mode} 一起用。`, true);
        return editFile(host, path, edits, backup, extra, { sudo, pswd, conn }, after);
      }
      const script = writeScript(path, mode, backup, { bytes: Buffer.byteLength(content!), expectSha, after });
      return write(host, script, { stdin: content, extra, sudo, pswd, conn }, after);
    },
  );
}

async function write(host: string, script: string, opts: Parameters<typeof runRaw>[2], after?: string) {
  const timeoutS = after === undefined ? undefined : 60 + 2 * (AFTER_S + KILL_GRACE_S);
  const r = await runRaw(host, sh(script), { ...opts, timeoutS });
  return { ...formatResult(r), isError: r.code !== 0 };
}

/** 超过这个大小的文件不接受 edits，因为文件要传到本机再传回去。 */
const MAX_EDIT_BYTES = 1024 * 1024;

/** 按顺序应用 `edits`，后一个看到的是前一个改完的文本；找不到，或不止一处又没传 all，就抛错。 */
export function applyEdits(text: string, edits: Edits): string {
  return edits.reduce((t, e, i) => {
    const parts = t.split(e.old);
    if (parts.length === 1) throw new Error(`edits[${i}].old 在文件里出现 0 次；请从当前文件里原样复制，空白也要一致。`);
    if (parts.length > 2 && !e.all) {
      throw new Error(`edits[${i}].old 出现了 ${parts.length - 1} 次，只能出现 1 次；请带上前后几行让它唯一，或传 all: true 全部替换。`);
    }
    return parts.join(e.new);
  }, text);
}

/**
 * 读出文件，在本机应用 edits，再经 writeScript 写回；写之前先核对文件的 sha256 和读出时一致。
 * 主机上不需要 python 或 sed。
 */
async function editFile(
  host: string,
  path: string,
  edits: Edits,
  backup: boolean,
  extra: ToolExtra,
  access: { sudo?: boolean; pswd?: string; conn?: Conn },
  command?: string,
) {
  const read = await runRaw(
    host,
    sh(`p=${shQuote(path)}; [ -L "$p" ] && p=$(readlink -f "$p")
[ -f "$p" ] || { echo "not a file: $p" >&2; exit 1; }
[ -r "$p" ] || { echo "没有读取 $p 的权限，请带 sudo: true 重试。" >&2; exit 1; }
[ "$(wc -c < "$p")" -le ${MAX_EDIT_BYTES} ] || { echo "too big for edits (over 1 MB): $p" >&2; exit 1; }
base64 < "$p"`),
    { extra, ...access },
  );
  if (read.code !== 0) return { ...formatResult(read), isError: true };
  const buf = Buffer.from(read.stdout, "base64");
  const before = buf.toString("utf8");
  if (!Buffer.from(before, "utf8").equals(buf)) return text(`${path} 不是 UTF-8 文本，请改用 content 整份写入。`, true);
  const after = applyEdits(before, edits);
  const sha = createHash("sha256").update(buf).digest("hex");
  const script = writeScript(path, "overwrite", backup, { expectSha: sha, bytes: Buffer.byteLength(after), after: command });
  return write(host, script, { stdin: after, extra, ...access }, command);
}

/**
 * 把标准输入写进 `path`。内容先写到目标旁边的临时文件，写入被拒或失败时原文件不受影响。内容里有
 * REDACTED 时拒绝写入，除非原文件里本来就有：这个标记来自打码后的工具输出，写回去会冲掉真密钥。
 */
export function writeScript(
  path: string, mode: "overwrite" | "append" | "create", backup: boolean,
  o: { expectSha?: string; after?: string; bytes?: number; afterS?: number } = {},
): string {
  const { expectSha, after, bytes, afterS = AFTER_S } = o;
  const unchanged = expectSha
    ? `[ -f "$p" ] && [ "$(sha256sum < "$p" | cut -d' ' -f1)" = ${shQuote(expectSha)} ] || ` +
      `{ echo "$p 读过以后又被改了，没有写入；请重新读取再改。" >&2; exit 1; }`
    : "";
  return `set -e
p=${shQuote(path)}
${mode === "create" ? `check_new() {
  [ -e "$p" ] || [ -L "$p" ] || return 0
  printf '%s 已经存在，没有改动；先读全再整份写，或用 edits 改其中几处。\\n' "$p" >&2; exit 1
}
check_new` : `[ -L "$p" ] && p=$(readlink -f "$p")
[ ! -d "$p" ] || { echo "$p 是目录，不能当文件写。" >&2; exit 1; }
[ ! -e "$p" ] || [ -f "$p" ] || { echo "$p 不是普通文件。" >&2; exit 1; }`}
${unchanged}
d=$(dirname "$p"); mkdir -p "$d"
${BACKUP_FN}
t=$(mktemp "$d/.mcp-write.XXXXXX"); trap 'rm -f "$t"' EXIT
# 断线后写报错会收到 PIPE，不接住就来不及删临时文件。
trap 'exit 1' PIPE
cat > "$t"
${bytes === undefined ? "" : `got=$(wc -c < "$t")
[ "$got" -eq ${bytes} ] || { echo "内容没有传完（应有 ${bytes} 字节，收到 $((got)) 字节），$p 没有改动，请重试。" >&2; exit 1; }`}
if grep -qF ${shQuote(REDACTED)} "$t" && ! { [ -f "$p" ] && grep -qF ${shQuote(REDACTED)} "$p"; }; then
  echo "refused: content contains ${REDACTED}, a value masked in tool output; read it with redact:false and write the real value" >&2
  exit 1
fi
if [ ${shQuote(mode)} = append ]; then
  cat "$t" >> "$p"; echo "appended to $p ($(wc -c < "$p") bytes now)"; exit 0
fi
${unchanged && `# 传内容要时间，期间文件可能又被改了。
${unchanged}`}
if [ ${shQuote(mode)} != create ] && [ -e "$p" ]; then
  owner() { stat -c %u:%g "$1" 2>/dev/null || stat -f %u:%g "$1"; }
  o=$(owner "$p")
  m=$(stat -c %a "$p" 2>/dev/null || stat -f %Mp%Lp "$p")
  # chown 会清掉 setuid，必须先于 chmod。
  chown "$o" "$t" 2>/dev/null || true
  case $(uname -s) in
    MINGW*|MSYS*|CYGWIN*) ;;
    *) [ "$(owner "$t")" = "$o" ] || { echo "没有权限保留 $p 的属主和属组（原来是 $o），没有改动；请带 sudo: true 重试。" >&2; exit 1; } ;;
  esac
  chmod "$m" "$t"
  if [ ${backup ? 1 : 0} = 1 ]; then bk "$p" auto "$(echo "$p" | sed 's|^/||; s|/|_|g')"; fi
  ${after === undefined ? "" : `ln "$p" "$t.old"`}
else
  chmod "$(printf '%o' $((0666 & ~$(umask))))" "$t"
fi
${mode === "create" ? `if ln "$t" "$p" 2>/dev/null; then rm -f "$t"; else check_new; mv "$t" "$p"; fi` : `mv -f "$t" "$p"`}
${after === undefined ? "" : `timed_out() {
  echo 'after 跑了 ${afterS} 秒还没结束，已停掉并放回原文件。新内容可能已经被服务加载，请检查。' >&2
  exit 124
}
restore() {
  trap '' TERM
  if [ -e "$t.old" ]; then mv -f "$t.old" "$p"; else rm -f "$p"; fi
  # 重跑时原文件已经放回，再恢复一次会把它删掉。
  trap timed_out TERM
}
trap 'restore; timed_out' TERM
expired=0
run_after() {
  if ! timeout --version 2>/dev/null | grep -Eq '(GNU|uutils) coreutils'; then sh -c "$1" 2>&1; return; fi
  # 命令输出走 fd 3，退出码单独读，避免把命令自己的 124 当超时。中间的 sh 要等到子进程退出或被 KILL。
  rc=$(timeout -k ${KILL_GRACE_S} ${afterS} sh -c 'trap "exit 124" TERM; sh -c "$1" >&3 3>&-; echo $?' sh "$1" 2>&3) || {
    rc=$?
    case $rc in 124|137) expired=1 ;; esac
  }
  return "$rc"
} 3>&1
if run_after ${shQuote(after)}; then trap - TERM; rm -f "$t.old"
else
  n=$?
  restore
  [ "$expired" = 0 ] || timed_out
  m=0; run_after ${shQuote(after)} >/dev/null || m=$?
  printf 'after 失败（退出码 %s），已放回原文件，重跑一次的退出码是 %s。\\n' "$n" "$m" >&2
  exit 1
fi`}
echo "wrote $p ($(wc -c < "$p") bytes)"`;
}
