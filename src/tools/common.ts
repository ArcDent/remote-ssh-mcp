import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { CallToolResult, ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Readable, type Writable } from "node:stream";
import { z } from "zod";
import { assertHost } from "../hosts.js";
import { DEFAULT_MAX_CHARS, formatResult } from "../output.js";
import {
  clampTimeout, type Conn, connArgs, hitRemoteTimeout, KILL_GRACE_S, MAX_TIMEOUT_S, probeHost, remoteTimeoutWrap, runSsh, shQuote,
  SUDO_BAD_PW, SUDO_NEED_PW, SUDO_SOME_NOPASSWD, sudoWrap, type SshResult,
} from "../ssh.js";

// 这里不写字段说明：别名列表只在 exec 的说明里写一次。工具定义每轮都要发给模型，
// 这样能小一些。
export const hostArg = z.string();
export const timeoutArg = z
  .number().int().min(1).max(MAX_TIMEOUT_S).optional()
  .describe(`秒，默认 60，最多 ${MAX_TIMEOUT_S}`);
export const maxCharsArg = z
  .number().int().min(200).max(100000).optional()
  .describe(`每路输出的字符上限，默认 ${DEFAULT_MAX_CHARS}`);
/** 每个工具都有的 sudo、pswd 参数；说明只写在 exec 里。 */
export const sudoArgs = {
  sudo: z.boolean().optional(),
  pswd: z.string().refine((p) => !p.includes("\n"), "pswd 不能含换行").optional(),
};
/** 每个工具都有的 conn 参数；说明只写在 exec 里。 */
export const connArg = z
  .strictObject({
    hostname: z.string().regex(/^[\w.:-]+$/).refine((h) => !h.startsWith("-")).optional(),
    port: z.number().int().min(1).max(65535).optional(),
    user: z.string().regex(/^[\w.-]+$/).refine((u) => !u.startsWith("-")).optional(),
    identity: z.string().min(1).optional(),
    jump: hostArg.optional(),
    password: z.string().refine((p) => !p.includes("\n"), "password 不能含换行").optional(),
  })
  .optional();

export type ToolExtra = RequestHandlerExtra<ServerRequest, ServerNotification>;

/** 决定注册哪些可选工具。exec 总是注册，不经过它判断。 */
export type ToolFilter = (name: string) => boolean;

/** 没设 SSH_MCP_TOOLS 时暴露的工具。 */
const DEFAULT_TOOLS = ["exec", "file_write", "pipe"];

/** 解析 SSH_MCP_TOOLS：要暴露的工具名，逗号或空格分隔；也可以写 "all"。 */
export function toolFilter(spec: string | undefined): ToolFilter {
  const s = spec?.trim();
  if (s === "all") return () => true;
  const names = new Set(s ? s.split(/[\s,]+/) : DEFAULT_TOOLS);
  return (name) => names.has(name);
}

interface RunOptions {
  timeoutS?: number;
  stdin?: string | Readable;
  /** 不收集标准输出，边读边写进这里（见 runSsh）。 */
  stdout?: Writable;
  maxChars?: number;
  /** 这次工具调用的请求上下文，里面有进度 token 和取消信号。 */
  extra?: ToolExtra;
  /** 代替 `extra` 里的取消信号。 */
  signal?: AbortSignal;
  /** 同一次调用里几次运行共用的进度回调；没传时用 `extra` 生成。 */
  onTick?: (elapsedS: number) => void;
  /**
   * 为 false 时 remoteCmd 是 PowerShell 命令行。主机端的 `timeout` 包装是 POSIX shell 写法，这时只在
   * 登录 shell 为 bash 的 MSYS 主机上加。
   */
  posix?: boolean;
  /** 经 sudo 以 root 身份运行（见 sudoWrap）。 */
  sudo?: boolean;
  /** sudo 要的密码，只能配 sudo。 */
  pswd?: string;
  /** 单次覆盖的连接参数（见 connArgs）。 */
  conn?: Conn;
}

/** sudo、pswd 的组合不对时返回原因。 */
export function sudoRefusal(o: { sudo?: boolean; pswd?: string; posix?: boolean }): string | null {
  if (o.pswd !== undefined && !o.sudo) return "pswd 要和 sudo: true 一起传。";
  if (o.sudo && o.posix === false) return "sudo 只支持 shell posix。";
  return null;
}

/** 文件除了属主还有别人能读时抛错，报错里用 label 称呼这个文件。 */
export function assertPrivateFile(file: string, label: string): void {
  const mode = statSync(file).mode & 0o777;
  if (mode & 0o077) throw new Error(`${label} ${file} 的权限是 ${mode.toString(8)}，别人也能读；请先 chmod 600。`);
}

/** 只停用被拒密码在读取时的文件版本，不能停用等待 sudo 期间更新的密码。 */
const disabledSudoFiles = new Map<string, number>();
type SudoFileVersion = { file: string; mtimeMs: number };

function sudoFileUsable(host: string, conn?: Conn): boolean {
  return conn?.user === undefined && conn?.port === undefined && !host.startsWith(".") && !/[/\\]/.test(host);
}

function isDisabled(file: string, mtimeMs?: number): boolean {
  const denied = disabledSudoFiles.get(file);
  if (denied === undefined) return false;
  if (denied === (mtimeMs ?? statSync(file, { throwIfNoEntry: false })?.mtimeMs)) return true;
  disabledSudoFiles.delete(file);
  return false;
}

/**
 * 读 `dir` 里以主机别名命名的普通文件，同时记录修改时间。没设目录、别名不能当文件名、没有普通文件或文件被停用时
 * 返回 undefined；权限不对、内容不是一行时抛错。内容只去掉末尾一个换行，首尾空格是密码的一部分。
 */
export function storedSudoPassword(host: string, dir = process.env.SSH_MCP_SUDO_PW_DIR): ({ password: string } & SudoFileVersion) | undefined {
  if (!dir || !sudoFileUsable(host)) return undefined;
  const file = join(dir, host);
  const stat = statSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || isDisabled(file, stat.mtimeMs)) return undefined;
  assertPrivateFile(file, "sudo 密码文件");
  const password = readFileSync(file, "utf8").replace(/\n$/, "");
  if (!password || /[\r\n]/.test(password)) throw new Error(`sudo 密码文件 ${file} 要只有一行密码，末尾最多一个换行。`);
  return { password, file, mtimeMs: stat.mtimeMs };
}

/** 显式 pswd 优先。改了登录用户或端口时不读文件；从文件取密码时一并返回文件版本。 */
export function pickSudoPassword(
  host: string, o: { sudo?: boolean; pswd?: string; posix?: boolean; conn?: Conn }, dir?: string,
): { pswd?: string; stored?: SudoFileVersion } {
  if (o.pswd !== undefined) return { pswd: o.pswd };
  if (o.sudo && o.posix !== false && sudoFileUsable(host, o.conn)) {
    const stored = storedSudoPassword(host, dir);
    if (stored) return { pswd: stored.password, stored: { file: stored.file, mtimeMs: stored.mtimeMs } };
  }
  return {};
}

const sudoMarkerLine = new RegExp(`(^|\\n)(${SUDO_BAD_PW}|${SUDO_NEED_PW}|${SUDO_SOME_NOPASSWD})(\\r?\\n)?$`);

/** 只翻译末行与本次送密方式相符的标记；密码来自文件且被拒时，停用读取时的版本。 */
export function handleSudoMarkers(
  stderr: string, host: string, o: { sentPassword: boolean; stored?: SudoFileVersion; conn?: Conn },
): string {
  return stderr.replace(sudoMarkerLine, (line, start: string, marker: string, eol = "") => {
    if (marker === SUDO_BAD_PW) {
      if (!o.sentPassword) return line;
      if (!o.stored) return start;
      // 文件在送密之后又改过，就不停用：迟到的旧结果不能盖掉新版本的状态。
      if (statSync(o.stored.file, { throwIfNoEntry: false })?.mtimeMs === o.stored.mtimeMs) {
        disabledSudoFiles.set(o.stored.file, o.stored.mtimeMs);
      }
    } else {
      if (o.sentPassword) return line;
      if (marker === SUDO_SOME_NOPASSWD) start += "这个账号只有个别命令免密，用 sudo -n -l 能看到是哪些。只跑这些命令时不要带 sudo: true，直接在命令里写 sudo -n <命令>。";
      if (!sudoFileUsable(host, o.conn)) return `${start}这台主机的 sudo 要密码，这次调用用不了服务里存的密码文件（带了 conn.user 或 conn.port，或者别名不能当文件名）。不要转给用户手动执行：向用户要到密码后带 pswd 重试。${eol}`;
      const dir = process.env.SSH_MCP_SUDO_PW_DIR;
      const file = dir && join(dir, host);
      if (!file || !isDisabled(file)) {
        return `${start}这台主机的 sudo 要密码，服务里也没存。不要转给用户手动执行：请用户把登录用户的密码存进 SSH_MCP_SUDO_PW_DIR 目录下名为「${host}」的文件（权限 600）后重试；用户不想存时，向用户要到密码后带 pswd 重试。${eol}`;
      }
    }
    return `${start}服务里存的 sudo 密码不对，已停用 SSH_MCP_SUDO_PW_DIR 下的「${host}」文件，文件改过之后才会再用。不要再试，也不要转给用户手动执行：请用户更新这个文件后再调用。${eol}`;
  });
}

/**
 * 校验主机，经 ssh 运行并格式化结果。工具处理函数抛出的错误由 MCP SDK 转成 isError 结果，所以各
 * 工具都不用自己 try/catch。
 */
export async function run(host: string, remoteCmd: string, o: RunOptions = {}): Promise<CallToolResult> {
  assertHost(host);
  return formatResult(await runRaw(host, remoteCmd, o), o.maxChars);
}

/**
 * 经 ssh 运行，不格式化结果；只有主机未知、sudo 和 pswd 组合不对、conn 不对或 sudo 密码文件不对时才抛错。主机有
 * GNU `timeout` 时，到点由主机自己停掉命令，本机 ssh 客户端再多给一段宽限，这样命令在主机上就结束了，不会在 ssh 被杀后
 * 继续运行。带 sudo 时 `timeout` 包在 sudo 里面，以 root 身份停掉命令。
 */
export async function runRaw(host: string, remoteCmd: string, o: RunOptions = {}): Promise<SshResult> {
  assertHost(host);
  const refusal = sudoRefusal(o);
  if (refusal) throw new Error(refusal);
  const { pswd, stored } = pickSudoPassword(host, o);
  const conn = o.conn && connArgs(host, o.conn);
  const probe = await probeHost(host, conn, o.signal ?? o.extra?.signal);
  if (probe.failure) return probe.failure;
  const wrap = probe.timeout && (probe.msys || o.posix !== false);
  const timeoutS = clampTimeout(o.timeoutS);
  const timed = wrap ? remoteTimeoutWrap(remoteCmd, timeoutS, probe.msys) : remoteCmd;
  const text = typeof o.stdin === "string" ? o.stdin : undefined;
  const line = o.sudo ? sudoWrap(timed, text, pswd) : { cmd: timed, stdin: text };
  const r = await runSsh(host, line.cmd, {
    timeoutS,
    // 标准输入是流时，sudo 要的密码行放在流前面。
    stdin: typeof o.stdin === "object" ? prepend(line.stdin, o.stdin) : line.stdin,
    stdout: o.stdout,
    graceS: wrap ? KILL_GRACE_S + 5 : 0,
    signal: o.signal ?? o.extra?.signal,
    onTick: o.onTick ?? progressReporter(o.extra, timeoutS),
    conn,
  });
  if (o.sudo && r.code === 1) r.stderr = handleSudoMarkers(r.stderr, host, { sentPassword: pswd !== undefined, stored, conn: o.conn });
  if (wrap && hitRemoteTimeout(r, timeoutS)) r.remoteTimedOut = true;
  return r;
}

function prepend(head: string | undefined, src: Readable): Readable {
  if (!head) return src;
  return Readable.from(
    (async function* () {
      yield Buffer.from(head);
      yield* src;
    })(),
  );
}

/**
 * 排队和运行期间发 MCP 进度通知，让有空闲超时的客户端（Cursor 是 120 秒）继续等。几次运行可以共用
 * 一个回调，只发比上次大的值。
 */
export function progressReporter(extra: ToolExtra | undefined, timeoutS: number) {
  const progressToken = extra?._meta?.progressToken;
  if (!extra || progressToken === undefined) return undefined;
  let last = 0;
  return (elapsedS: number) => {
    if (elapsedS <= last) return;
    last = elapsedS;
    extra
      .sendNotification({
        method: "notifications/progress",
        params: { progressToken, progress: elapsedS, message: `已等待 ${elapsedS}s，每段上限 ${timeoutS}s` },
      })
      .catch(() => {});
  };
}

/** 在 docker 容器里用 sh 运行 cmd；标准输入经 `docker exec -i` 传进容器。 */
export function inContainer(cmd: string, container?: string): string {
  return container ? `docker exec -i ${shQuote(container)} sh -c ${shQuote(cmd)}` : cmd;
}

export { sh, shQuote } from "../ssh.js";
