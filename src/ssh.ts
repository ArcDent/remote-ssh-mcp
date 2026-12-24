import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Transform, type Readable, type TransformCallback, type Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { assertHost, DEFAULT_SSH_CONFIG, resolvedConfig } from "./hosts.js";

const DEFAULT_TIMEOUT_S = 60;
const MAX_CAPTURE_BYTES = 8 * 1024 * 1024;
export const STDERR_TRUNCATED = "...[stderr 已截断]";
/** Cursor 对一次工具调用最多等 60 分钟，期间有进度通知也不例外。 */
export const MAX_TIMEOUT_S = 3600;
/** 远端 `timeout` 发出 TERM 后，再等多少秒发 KILL。 */
export const KILL_GRACE_S = 5;
/** 排队和运行期间发进度的间隔；Cursor 120 秒收不到进度就会丢弃这次调用。 */
const PROGRESS_INTERVAL_MS = 10_000;

/** 每次调用建立独立连接；协议心跳用于发现半开断链。 */
const SSH_OPTIONS = [
  "-o", "ControlMaster=no",
  "-o", "ControlPath=none",
  "-o", "ControlPersist=no",
  "-o", "ServerAliveInterval=15",
  "-o", "ServerAliveCountMax=3",
  "-o", "ConnectionAttempts=1",
  "-o", "BatchMode=yes",
  "-o", "ConnectTimeout=10",
  "-o", "StdinNull=no",
  "-T",
];

/** 单次覆盖的连接参数，见 connArgs。 */
export interface Conn {
  hostname?: string;
  port?: number;
  user?: string;
  identity?: string;
  jump?: string;
  password?: string;
}

/** connArgs 的结果：放在 SSH_OPTIONS 前面的 ssh 选项，以及要经 askpass 交给 ssh 的密码。 */
export interface ConnArgs {
  args: string[];
  password?: string;
  identityConfig?: string;
}

/**
 * 把 conn 换成 ssh 选项。ssh 对同一选项只认第一次给的值，这些选项放在 SSH_OPTIONS 前面，
 * 让密码登录的 BatchMode=no 优先。跳板必须是 ssh config 里的别名；改 HostName 时，对端的主机密钥
 * 必须和 known_hosts 里这个别名原来的记录一致，保证连上的还是同一台机器。参数不对时抛错。
 */
export function connArgs(host: string, c: Conn, configPath?: string): ConnArgs {
  const args: string[] = [];
  if (c.jump !== undefined) {
    assertHost(c.jump, configPath);
    args.push("-J", c.jump);
  }
  if (c.port !== undefined) args.push("-p", String(c.port));
  if (c.user !== undefined) args.push("-l", c.user);
  if (c.identity !== undefined) {
    const key = localFile(c.identity);
    if (!key) throw new Error(`conn.identity 不是本机上的文件：${c.identity}`);
    args.push("-i", key, "-o", "IdentitiesOnly=yes");
  }
  if (c.hostname !== undefined) {
    const known = knownHostName(host, configPath);
    if (!known) {
      throw new Error(`known_hosts 里没有「${host}」的主机密钥，没法核对改连的地址；请先不带 conn.hostname 用别名连一次。`);
    }
    args.push(
      "-o", `HostName=${c.hostname}`, "-o", `HostKeyAlias=${known}`,
      "-o", "StrictHostKeyChecking=yes", "-o", "CheckHostIP=no",
    );
  }
  if (c.password !== undefined) {
    const first = c.identity !== undefined ? "publickey," : "";
    args.push(
      "-o", "BatchMode=no", "-o", "NumberOfPasswordPrompts=1",
      "-o", `PreferredAuthentications=${first}password,keyboard-interactive`, "-o", "StrictHostKeyChecking=accept-new",
    );
  }
  const result: ConnArgs = { args, password: c.password };
  if (c.identity !== undefined) {
    // -i 只会追加密钥。跳板仍要读原配置，只有目标别名要去掉原来的密钥和证书。
    const config = resolvedConfig(host, configPath).replace(/^(host|identityfile|certificatefile) .*\n/gm, "")
      .replace(/^(identityagent|controlpath) (.* .*)$/gm, '$1 "$2"')
      .replace(/^(userknownhostsfile|globalknownhostsfile) (.+)$/gm, (_, name, list) =>
        `${name} ${knownHostsFiles(list).map((p) => `"${p}"`).join(" ")}`);
    result.identityConfig = `Host ${host}\n${config}Host * !${host}\nInclude "${configPath ?? DEFAULT_SSH_CONFIG}"\n`;
  }
  return result;
}

/** 展开开头的 `~`；是本机上的普通文件时返回展开后的路径，否则返回 null。 */
export function localFile(p: string): string | null {
  const full = p.replace(/^~(?=\/|$)/, homedir());
  return existsSync(full) && statSync(full).isFile() ? full : null;
}

/** ssh -G 去掉了引号。能拼成现有文件的路径合起来，没建的文件也要留给 ssh。 */
function knownHostsFiles(list: string): string[] {
  const parts = list.split(" ");
  for (let i = 0; i < parts.length; i++) {
    for (let j = parts.length - 1; j >= i; j--) {
      const path = parts.slice(i, j + 1).join(" ");
      if (!localFile(path)) continue;
      parts.splice(i, j - i + 1, path);
      break;
    }
  }
  return parts;
}

/**
 * `host` 原来的主机在 known_hosts 里的名字：config 设了 HostKeyAlias 就用它，否则是 HostName，端口不是 22
 * 时写成 `[HostName]:端口`，和 ssh 记录时的写法一样。哪个 known_hosts 文件里都没有时返回 null。
 */
export function knownHostName(host: string, configPath?: string): string | null {
  const conf = new Map<string, string>();
  for (const line of resolvedConfig(host, configPath).split("\n")) {
    const i = line.indexOf(" ");
    if (i > 0) conf.set(line.slice(0, i), line.slice(i + 1).trim());
  }
  const hostname = conf.get("hostname") ?? host;
  const port = conf.get("port") ?? "22";
  const name = conf.get("hostkeyalias") ?? (port === "22" ? hostname : `[${hostname}]:${port}`);
  for (const list of [conf.get("userknownhostsfile"), conf.get("globalknownhostsfile")]) {
    if (!list) continue;
    for (const path of knownHostsFiles(list)) {
      const file = localFile(path);
      if (file && spawnSync("ssh-keygen", ["-F", name, "-f", file]).status === 0) return name;
    }
  }
  return null;
}

/** 带 conn.password 时 askpass 从这个环境变量取密码。 */
const SSH_PW_ENV = "MCP_SSH_PW";

/** 只给一次密码的临时 askpass 程序，写法同 sudoWrap 里的；用完调 remove 删掉。 */
function tempAskpass(): { file: string; remove: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "mcp-askpass-"));
  const file = join(dir, "askpass");
  writeFileSync(file, `#!/bin/sh
case "$1" in *passphrase*) exit 1;; esac
[ -e "$0.used" ] && exit 1
: > "$0.used"
printf '%s\\n' "$${SSH_PW_ENV}"
`, { mode: 0o700 });
  return { file, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

export interface SshResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** 输出超过 MAX_CAPTURE_BYTES 时，中间没收下的字节数。 */
  omitted?: { stdout: number; stderr: number };
  timedOut: boolean;
  timeoutS: number;
  /** 远端的 `timeout` 包装在 timeoutS 到点时停掉了命令。 */
  remoteTimedOut?: boolean;
  /** 客户端取消了这次工具调用。 */
  cancelled?: boolean;
  durationMs?: number;
}

interface SshOptions {
  timeoutS?: number;
  /** 传流时边读边写给 ssh，读完再关掉 ssh 的标准输入。 */
  stdin?: string | Readable;
  /** 传了就不收集标准输出，边读边写进这里；ssh 结束时关掉它。 */
  stdout?: Writable;
  maxStderrBytes?: number;
  /** 接收端暂停读取时，子进程已退出但输出管道还没关闭。 */
  onExit?: () => void;
  /** 本机 ssh 客户端过了 timeoutS 后还能多跑几秒，再被杀掉。 */
  graceS?: number;
  signal?: AbortSignal;
  /** 每隔 PROGRESS_INTERVAL_MS 调用一次，参数是已经过去的秒数。 */
  onTick?: (elapsedS: number) => void;
  conn?: ConnArgs;
}

export function clampTimeout(timeoutS?: number): number {
  return Math.min(Math.max(timeoutS ?? DEFAULT_TIMEOUT_S, 1), MAX_TIMEOUT_S);
}

/**
 * 限制本机并发子进程和远端 sshd 同时认证的连接数。sshd 的 MaxStartups 默认是 10:30:100，
 * 同一主机最多同时运行 8 个 ssh，其余排队等待。
 */
export const MAX_SESSIONS_PER_HOST = 8;

/** 同时最多放 `max` 个进入，其余按顺序排队。 */
export class Gate {
  private active = 0;
  private waiting: (() => void)[] = [];
  constructor(private readonly max: number) {}

  async enter(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false;
    if (this.active < this.max) {
      this.active++;
      return true;
    }
    // 离开的一方会把名额直接交给我们，所以 `active` 不变。
    return new Promise<boolean>((resolve) => {
      const admit = () => {
        signal?.removeEventListener("abort", cancel);
        resolve(true);
      };
      const cancel = () => {
        this.waiting.splice(this.waiting.indexOf(admit), 1);
        resolve(false);
      };
      this.waiting.push(admit);
      signal?.addEventListener("abort", cancel, { once: true });
    });
  }

  leave(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.active--;
  }
}

const gates = new Map<string, Gate>();

/**
 * 在 `host` 上运行 `remoteCmd`，效果同 `ssh host '<remoteCmd>'`：整个字符串作为一个参数交给
 * ssh，不经过本机 shell 的引号处理。
 */
export async function runSsh(host: string, remoteCmd: string, opts: SshOptions = {}): Promise<SshResult> {
  const started = Date.now();
  const ticker = opts.onTick && setInterval(
    () => opts.onTick?.(Math.round((Date.now() - started) / 1000)), PROGRESS_INTERVAL_MS,
  );
  let gate = gates.get(host);
  if (!gate) gates.set(host, (gate = new Gate(MAX_SESSIONS_PER_HOST)));
  const admitted = await gate.enter(opts.signal);
  try {
    if (!admitted || opts.signal?.aborted) {
      if (opts.stdout && !opts.stdout.writableEnded) opts.stdout.end();
      return {
        code: null, stdout: "", stderr: "", timedOut: false, timeoutS: clampTimeout(opts.timeoutS), cancelled: true, durationMs: 0,
      };
    }
    return await spawnSsh(host, remoteCmd, opts);
  } finally {
    clearInterval(ticker);
    if (admitted) gate.leave();
  }
}

/** 普通输出保留首尾，Monitor 指定上限的标准错误只保留开头。 */
function capture(stream: Readable, prefixLimit?: number) {
  const limit = prefixLimit ?? MAX_CAPTURE_BYTES;
  const half = MAX_CAPTURE_BYTES / 2;
  let headEnd = half;
  let buf = Buffer.alloc(0);
  let total = 0;
  stream.on("data", (chunk: Buffer) => {
    const end = total + chunk.length;
    if (buf.length < limit && end > buf.length) {
      const next = Buffer.allocUnsafe(Math.min(limit, Math.max(end, buf.length * 2)));
      buf.copy(next);
      buf = next;
    }
    if (total < limit) chunk.copy(buf, total);
    if (prefixLimit === undefined && end > limit) {
      // 第一次覆盖之前，按原来的下一字节判断头部是否留下半个 UTF-8 字符。
      if (total <= limit) {
        while (headEnd && (buf[headEnd] & 0xc0) === 0x80) headEnd--;
      }
      // 后半段循环覆盖。单块超过半段时只需要复制最后半段。
      const start = Math.max(limit, total, end - half);
      const copied = chunk.copy(buf, half + start % half, start - total);
      chunk.copy(buf, half, start - total + copied);
    }
    total = end;
  });
  return (extra = "") => {
    if (total <= limit) return { text: buf.toString("utf8", 0, total) + extra, omitted: 0 };
    if (prefixLimit !== undefined) {
      return { text: new StringDecoder().write(buf) + extra + `\n${STDERR_TRUNCATED}`, omitted: 0 };
    }
    const pivot = half + total % half;
    const head = buf.subarray(0, headEnd);
    const tail = Buffer.concat([buf.subarray(pivot), buf.subarray(half, pivot)]);
    // 优先丢掉断行，其次丢掉断词，否则半截密钥可能逃过打码。
    const left = head.includes("\n") ? "\n" : /\s(?=\S*$)/.exec(head.toString())?.[0];
    const right = tail.includes("\n") ? "\n" : /\s/.exec(tail.toString())?.[0];
    const end = left ? head.lastIndexOf(left) + Buffer.byteLength(left) : head.length;
    let start = right ? tail.indexOf(right) + Buffer.byteLength(right) : 0;
    while ((tail[start] & 0xc0) === 0x80) start++;
    const omitted = total - end - (tail.length - start);
    const first = head.toString("utf8", 0, end);
    const last = tail.toString("utf8", start);
    const marker = `...[输出过大，中间省略 ${omitted} 字节]...`;
    return { text: first + (first.endsWith("\n") ? "" : "\n") + marker + "\n" + last + extra, omitted };
  };
}

function spawnSsh(host: string, remoteCmd: string, opts: SshOptions): Promise<SshResult> {
  const timeoutS = clampTimeout(opts.timeoutS);
  const started = Date.now();
  return new Promise((resolve) => {
    const args = [...(opts.conn?.args ?? [])];
    let dir: string | undefined;
    if (opts.conn?.identityConfig) {
      dir = mkdtempSync(join(tmpdir(), "mcp-ssh-"));
      const file = join(dir, "config");
      writeFileSync(file, opts.conn.identityConfig, { mode: 0o600 });
      args.push("-F", file);
    }
    const password = opts.conn?.password;
    const askpass = password === undefined ? undefined : tempAskpass();
    const child = spawn("ssh", [...args, ...SSH_OPTIONS, "--", host, remoteCmd], {
      stdio: ["pipe", "pipe", "pipe"],
      env: askpass && { ...process.env, SSH_ASKPASS: askpass.file, SSH_ASKPASS_REQUIRE: "force", [SSH_PW_ENV]: password },
    });
    const out = opts.stdout ? undefined : capture(child.stdout);
    const err = capture(child.stderr, opts.maxStderrBytes);
    if (opts.stdout) child.stdout.pipe(opts.stdout);
    let timedOut = false;
    let cancelled = false;
    let done = false;
    const finish = (code: number | null, extraErr = "") => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      askpass?.remove();
      if (dir) rmSync(dir, { recursive: true, force: true });
      if (opts.stdout && !opts.stdout.writableEnded) opts.stdout.end();
      opts.signal?.removeEventListener("abort", onAbort);
      const stdout = out?.() ?? { text: "", omitted: 0 };
      const stderr = err(extraErr);
      resolve({
        code,
        stdout: stdout.text,
        stderr: stderr.text,
        ...(stdout.omitted || stderr.omitted ? { omitted: { stdout: stdout.omitted, stderr: stderr.omitted } } : {}),
        timedOut,
        timeoutS,
        cancelled,
        durationMs: Date.now() - started,
      });
    };
    // 取消或超时后立即返回，不再等输出管道关闭。
    const kill = () => {
      child.kill("SIGTERM");
      child.stdout.destroy();
      child.stderr.destroy();
      finish(null);
    };
    const onAbort = () => {
      cancelled = true;
      kill();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, (timeoutS + (opts.graceS ?? 0)) * 1000);
    child.stdin.on("error", () => {});
    if (typeof opts.stdin === "object") opts.stdin.pipe(child.stdin);
    else child.stdin.end(opts.stdin ?? "");

    child.on("error", (e) => finish(null, String(e)));
    if (opts.onExit) child.once("exit", opts.onExit);
    child.on("close", (code) => finish(code));
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** 原样转发数据，同时统计字节数和 sha256；pipe 工具把它接在来源和去处之间。 */
export class Tap extends Transform {
  bytes = 0;
  private hash = createHash("sha256");

  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    this.hash.update(chunk);
    this.bytes += chunk.length;
    cb(null, chunk);
  }

  /** 数据传完后调用一次。 */
  sha256(): string {
    return this.hash.digest("hex");
  }
}

/**
 * 让主机自己在 `timeoutS` 后停掉 `remoteCmd`（先 TERM，KILL_GRACE_S 秒后再 KILL），命令在主机上
 * 就结束了，不会在 ssh 被杀后继续运行。命令仍在登录 shell 里运行；外层包装交给 `sh` 执行，无论
 * 登录 shell 是什么都能解析。
 *
 * MSYS 上信号穿不过 Git 启动器，直接用它自己的 bash。timeout 发 KILL 时会连自己一起杀掉，
 * 留着 sh 当父进程才能传回 137，否则 ssh 会报 255，Git 启动器可能报 0。
 */
export function remoteTimeoutWrap(remoteCmd: string, timeoutS: number, msys = false): string {
  const shell = msys ? "/usr/bin/bash" : '"${SHELL:-sh}"';
  const script = `timeout -k ${KILL_GRACE_S} "$0" ${shell} -c "$1"; exit $?`;
  return `${sh(script)} ${timeoutS} ${shQuote(remoteCmd)}`;
}

/** timeout 发 TERM 后返回 124，发 KILL 后返回 137；命令自己提前返回这两个码不算超时。 */
export function hitRemoteTimeout(r: SshResult, timeoutS: number): boolean {
  const slackMs = Math.min(1000, timeoutS * 250);
  return (r.code === 124 || r.code === 137) && (r.durationMs ?? 0) >= timeoutS * 1000 - slackMs;
}

/** 带 pswd 时 askpass 从这个环境变量取密码；sudo 运行的命令里会去掉它。 */
const PW_ENV = "MCP_SUDO_PW";
/** sudoWrap 在主机要密码而没给密码时输出的一行，本机据此换成中文指引。 */
export const SUDO_NEED_PW = "sudo needs a password on this host: pass pswd";
export const SUDO_SOME_NOPASSWD = "sudo allows only some commands without a password";
/** sudoWrap 在给的密码被 sudo 拒绝时输出的一行。 */
export const SUDO_BAD_PW = "sudo rejected the password";

/**
 * 让 `remoteCmd` 经 sudo 以 root 身份运行（`-H` 让家目录也换成 root 的），返回新的命令行和标准输入。
 * 已经是 root 时直接运行，主机没装 sudo 也不影响。
 *
 * 不带 pswd 时用 `sudo -n`，主机要密码就直接失败，并提示传 pswd。带 pswd 时，密码作为标准输入的第一行
 * 传过去，不出现在命令行里，远端 `ps` 看不到；包装脚本读走这一行，余下的标准输入原样留给命令。密码经
 * 临时的 askpass 程序交给 sudo；两段脚本都先关闭命令跟踪，以免泄露密码。只有验证通过后才允许再次取密码。
 * 验证前先试免密：免密的账号同时在要密码的组里时，`sudo -v` 仍会要密码。
 */
export function sudoWrap(remoteCmd: string, stdin?: string, pswd?: string): { cmd: string; stdin?: string } {
  const asRoot = `[ "$(id -u)" = 0 ] && exec "\${SHELL:-sh}" -c "$1"
command -v sudo >/dev/null 2>&1 || { echo "sudo not found on this host" >&2; exit 127; }`;
  if (pswd === undefined) {
    const script = `${asRoot}
e=$(sudo -n true 2>&1) || {
  marker="${SUDO_NEED_PW}"
  sudo -n -l 2>/dev/null | grep -q 'NOPASSWD:' && marker="${SUDO_SOME_NOPASSWD}"
  printf '%s\\n' "$e" "$marker" >&2; exit 1
}
exec sudo -n -H -- "\${SHELL:-sh}" -c "$1"`;
    return { cmd: `${sh(script)} sh ${shQuote(remoteCmd)}`, stdin };
  }
  const script = `set +x
IFS= read -r p
${asRoot}
a=$(mktemp -d "\${HOME:-/tmp}/.mcp-askpass.XXXXXX") || exit 1
trap 'rc=$?; [ ! -e "$a/askpass.denied" ] || echo "${SUDO_BAD_PW}" >&2; rm -rf "$a"; exit "$rc"' EXIT
trap 'exit 1' HUP INT TERM
cat > "$a/askpass" <<'EOF'
#!/bin/sh
set +x
[ -e "$0.used" ] && { : > "$0.denied"; exit 1; }
: > "$0.used"
printf '%s\\n' "$${PW_ENV}"
EOF
chmod 700 "$a/askpass"
sudo -n true 2>/dev/null || ${PW_ENV}=$p SUDO_ASKPASS=$a/askpass sudo -A -v >/dev/null || {
  rc=$?
  [ -e "$a/askpass.used" ] || exit "$rc"
  : > "$a/askpass.denied"
  exit 1
}
rm -f "$a/askpass.used"
${PW_ENV}=$p SUDO_ASKPASS=$a/askpass sudo -A -H -- env -u ${PW_ENV} "\${SHELL:-sh}" -c "$1"`;
  return { cmd: `${sh(script)} sh ${shQuote(remoteCmd)}`, stdin: `${pswd}\n${stdin ?? ""}` };
}

/** 第一次调用某台主机时探测到的信息。 */
export interface HostInfo {
  /** `uname -s` 的输出，如 Linux、MINGW64_NT-10.0；探测不到时为空串。 */
  os: string;
  /** 有 GNU 或 uutils 的 `timeout`，主机能自己停掉命令（见 remoteTimeoutWrap）。 */
  timeout: boolean;
  /**
   * 是 MSYS 主机，即登录 shell 为 Git Bash、MSYS2 或 Cygwin 的 Windows 主机：$SHELL 可能是信号
   * 穿不过去的原生启动器（见 remoteTimeoutWrap）。
   */
  msys: boolean;
}

/**
 * 解析探测输出：先是 `timeout --version` 的第一行，再是 `os=<uname -s>`。只认 GNU coreutils 和
 * uutils 的 timeout，busybox 的 timeout 没有 `-k`。
 */
export function parseProbe(out: string): HostInfo {
  return {
    timeout: /\b(GNU|uutils) coreutils\b/.test(out),
    msys: /^os=(MINGW|MSYS|CYGWIN)/m.test(out),
    os: /^os=(.*)$/m.exec(out)?.[1].trim() ?? "",
  };
}

const hostInfo = new Map<string, HostInfo>();
type ProbeInfo = HostInfo & { failure?: SshResult };
const probing = new Map<string, { controller: AbortController; waiters: number; result: Promise<ProbeInfo> }>();

function cancelledProbe(): ProbeInfo {
  return { timeout: false, msys: false, os: "", failure: {
    code: null, stdout: "", stderr: "", timedOut: false, timeoutS: 15, cancelled: true, durationMs: 0,
  } };
}

/** 默认别名共享探测并缓存成功结果；带 conn 时独立探测，不读写别名缓存。 */
export async function probeHost(host: string, conn?: ConnArgs, signal?: AbortSignal): Promise<ProbeInfo> {
  if (signal?.aborted) return cancelledProbe();
  const probe = async (signal?: AbortSignal): Promise<ProbeInfo> => {
    const cmd = 'timeout --version 2>/dev/null | head -n 1; echo "os=$(uname -s 2>/dev/null)"';
    const r = await runSsh(host, sh(cmd), { timeoutS: 15, conn, signal });
    if (r.timedOut || r.cancelled || r.code === 255 || r.code === null) {
      return { timeout: false, msys: false, os: "", failure: r };
    }
    return parseProbe(r.stdout);
  };
  if (conn !== undefined) return probe(signal);
  const cached = hostInfo.get(host);
  if (cached) return cached;
  let pending = probing.get(host);
  if (!pending) {
    const controller = new AbortController();
    const entry = { controller, waiters: 0, result: probe(controller.signal).finally(() => {
      if (probing.get(host) === entry) probing.delete(host);
    }) };
    probing.set(host, pending = entry);
  }
  pending.waiters++;
  let released = false;
  let abort = () => {};
  const release = () => {
    if (released) return;
    released = true;
    signal?.removeEventListener("abort", abort);
    // 最后一个等待者取消时同步移除旧探测，避免同一步重入或迟到的结果写入缓存。
    if (--pending.waiters === 0 && probing.get(host) === pending) {
      probing.delete(host);
      pending.controller.abort();
    }
  };
  const cancelled = signal && new Promise<ProbeInfo>((resolve) => {
    abort = () => { release(); resolve(cancelledProbe()); };
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    const info = await (cancelled ? Promise.race([pending.result, cancelled]) : pending.result);
    if (signal?.aborted) return cancelledProbe();
    if (!info.failure) hostInfo.set(host, info);
    return info;
  } finally {
    release();
  }
}

export function shQuote(s: string): string {
  return "'" + s.replace(/'/g, `'\\''`) + "'";
}

/** 包装生成的 POSIX 脚本，无论远端登录 shell 是什么都交给 `sh` 运行。 */
export function sh(script: string): string {
  return `sh -c ${shQuote(script)}`;
}
