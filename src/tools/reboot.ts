import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { assertHost } from "../hosts.js";
import { formatResult, text, withHeader } from "../output.js";
import { decodeClixml, powershellCommand } from "../shell.js";
import { connArgs, type HostInfo, probeHost } from "../ssh.js";
import { connArg, hostArg, progressReporter, runRaw, sh, sudoArgs, type ToolExtra, type ToolFilter } from "./common.js";

/** 等主机回来时每隔多久试一次。 */
const POLL_MS = 5000;
const MAX_WAIT_S = 900;
const READ_BOOT_ID = "cat /proc/sys/kernel/random/boot_id";

/** Linux 走 boot_id；MSYS 主机和探测不到系统名的主机（默认 shell 是 cmd 或 PowerShell）按 Windows 处理；其余不支持。 */
export function hostKind(info: HostInfo): "linux" | "windows" | null {
  if (info.os === "Linux") return "linux";
  return info.msys || info.os === "" ? "windows" : null;
}

const login1 = "busctl call org.freedesktop.login1 /org/freedesktop/login1 org.freedesktop.login1.Manager";
/** 先问 logind 这台机器能不能重启进固件设置，能才设好标记；不能就报错退出，不重启。 */
export const LINUX_FIRMWARE_PREP = `cap=$(${login1} CanRebootToFirmwareSetup)
[ "$cap" = 's "yes"' ] || { printf 'firmware setup not supported: CanRebootToFirmwareSetup returned %s\\n' "$cap" >&2; exit 1; }
${login1} SetRebootToFirmwareSetup b true >/dev/null || exit 1`;

/**
 * 隔 delayS 秒后在后台重启，命令立即返回；输出全部丢掉、忽略挂断信号，ssh 会话关掉后照样执行。
 * 没有 systemctl 时用 reboot。
 */
export function rebootLater(delayS: number): string {
  return `nohup sh -c 'sleep ${delayS}; systemctl reboot 2>/dev/null || reboot' >/dev/null 2>&1 </dev/null &`;
}

/** Linux 上一次 ssh 做完：读 boot_id、确认是 root、需要时设好进固件设置的标记、在后台发出重启，最后输出 boot_id。 */
export function linuxStartScript(firmware: boolean): string {
  return `b=$(${READ_BOOT_ID}) || { echo "cannot read boot_id (reboot needs a Linux host)" >&2; exit 1; }
[ "$(id -u)" = 0 ] || { echo "not root: pass sudo" >&2; exit 1; }
${firmware ? LINUX_FIRMWARE_PREP + "\n" : ""}${rebootLater(2)}
echo "$b"`;
}

/** Windows PowerShell 脚本：同步执行 shutdown.exe，5 秒后重启，退出码不为 0 时照原样退出。 */
export function windowsRebootScript(firmware: boolean): string {
  return `shutdown.exe /r${firmware ? " /fw" : ""} /t 5
if ($LASTEXITCODE -ne 0) {
  [Console]::Error.WriteLine("shutdown.exe exited with $LASTEXITCODE")
  exit $LASTEXITCODE
}`;
}

/** 读 Windows 的开机时长，单位秒。 */
export const WINDOWS_UPTIME = "(Get-CimInstance Win32_PerfFormattedData_PerfOS_System).SystemUpTime";

/** 开机时长比发出重启后过去的时间还短，说明重启过了。 */
export function windowsBack(uptimeS: string, elapsedS: number): boolean {
  return uptimeS.trim() !== "" && Number(uptimeS) < elapsedS;
}

/** Windows 回来后报告开机时间，以及设为自动启动、没在运行、出错停下的服务；1077 表示开机后还没尝试启动过，不算出错。 */
const WINDOWS_AFTER = `(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToString("o")
"== failed services"
$failed = Get-CimInstance Win32_Service -Filter "StartMode = 'Auto' AND State <> 'Running' AND ExitCode <> 0 AND ExitCode <> 1077"
if ($failed) { $failed | Format-Table Name,State,ExitCode } else { "none" }`;

interface Clock {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

const realClock: Clock = { now: () => performance.now(), sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) };

type IsBack = (value: string, elapsedS: number) => boolean;

/**
 * 每隔 POLL_MS 读一次，看主机回来没有：old 是字符串时读到和它不同的 boot_id 就算回来了，是函数时由它判断。到 waitS
 * 还没回来时区分旧值、连得上但查询失败（空串）和连不上（null）。
 */
export async function waitForBoot(
  read: () => Promise<string | null>,
  old: string | IsBack,
  waitS: number,
  onTick?: (elapsedS: number) => void,
  clock: Clock = realClock,
): Promise<{ back: true; downS: number } | { back: false; error: string }> {
  const start = clock.now();
  for (;;) {
    const value = await read();
    const downS = Math.round((clock.now() - start) / 1000);
    onTick?.(downS);
    if (value && (typeof old === "string" ? value !== old : old(value, downS))) return { back: true, downS };
    if (clock.now() - start >= waitS * 1000) {
      if (value === "") return { back: false, error: `等了 ${waitS} 秒，主机连得上但查询一直失败，没法确认有没有重启过。` };
      if (value === old) return { back: false, error: `等了 ${waitS} 秒，boot_id 一直没变，重启命令可能没生效。` };
      if (value && typeof old === "function") return { back: false, error: `等了 ${waitS} 秒，主机一直没有重启过的迹象，重启命令可能没生效。` };
      return { back: false, error: `等了 ${waitS} 秒主机还没回来，可能还在启动，稍后用 exec 再看看。` };
    }
    await clock.sleep(POLL_MS);
  }
}

/**
 * 重启进固件设置时，连不上才算掉线。连得上但查询失败则继续等；读到新的开机记录说明直接回了系统。
 */
export async function waitForFirmware(
  read: () => Promise<string | null>, isBack: IsBack, waitS: number,
  onTick?: (elapsedS: number) => void, clock: Clock = realClock,
): Promise<{ state: "down"; downS: number } | { state: "booted" | "stuck" }> {
  const start = clock.now();
  for (;;) {
    const value = await read();
    const downS = Math.round((clock.now() - start) / 1000);
    onTick?.(downS);
    if (value === null) return { state: "down", downS };
    if (value && isBack(value, downS)) return { state: "booted" };
    if (clock.now() - start >= waitS * 1000) return { state: "stuck" };
    await clock.sleep(POLL_MS);
  }
}

const inputSchema = {
  host: hostArg,
  firmware_setup: z.boolean().optional().describe("重启进 BIOS/UEFI 设置界面；主机掉线就返回，之后要有人到机器前操作"),
  wait: z.number().int().min(30).max(MAX_WAIT_S).default(300).describe(`最多等多少秒，默认 300，最多 ${MAX_WAIT_S}`),
  ...sudoArgs,
  conn: connArg,
};

type RebootArgs = z.infer<z.ZodObject<typeof inputSchema>>;

export function registerReboot(server: McpServer, on: ToolFilter): void {
  if (on("reboot")) server.registerTool(
    "reboot",
    {
      description:
        "重启 Linux 或 Windows 主机并等它回来：Linux 比较重启前后的 boot_id，Windows 看开机时长有没有清零；返回停机时长和没起来的服务。" +
        "带 firmware_setup 时重启进 BIOS/UEFI 设置界面，主机掉线就返回。host、sudo、pswd、conn 同 exec，Linux 非 root 登录时要带 sudo，Windows 不用。",
      inputSchema,
    },
    (a, extra) => reboot(a, extra),
  );
}

export async function reboot(a: RebootArgs, extra: ToolExtra): Promise<CallToolResult> {
  const { host, conn, wait } = a;
  assertHost(host);
  const probe = await probeHost(host, conn && connArgs(host, conn), extra.signal);
  if (probe.failure) return formatResult(probe.failure);
  const kind = hostKind(probe);
  if (!kind) return text(`reboot 不支持 ${probe.os} 主机，只支持 Linux 和 Windows，没有重启。`, true);

  const win = kind === "windows";
  const fw = a.firmware_setup === true;
  const opts = win ? { posix: false, conn, extra } : { conn, extra };
  const result = (r: CallToolResult) => win && (a.sudo === true || a.pswd !== undefined)
    ? withHeader("Windows 主机不用 sudo，已忽略 sudo 和 pswd。", r) : r;
  const start = win
    ? await runRaw(host, powershellCommand("powershell", windowsRebootScript(fw)), opts)
    : await runRaw(host, sh(linuxStartScript(fw)), { ...opts, sudo: a.sudo, pswd: a.pswd });
  // 登录提示可能带时间，不能把它算进 boot_id。
  const bootValue = (out: string) => win ? out.trim()
    : out.match(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi)?.at(-1)?.toLowerCase() ?? "";
  const oldId = bootValue(start.stdout);
  if (start.code !== 0 || (!win && !oldId)) {
    if (win) start.stderr = decodeClixml(start.stderr);
    return result({ ...formatResult(start), isError: true });
  }
  const readCmd = win ? powershellCommand("powershell", WINDOWS_UPTIME) : READ_BOOT_ID;
  let loginError = "";
  const read = async () => {
    if (extra.signal.aborted) throw new Error("客户端取消了调用，主机可能正在重启。");
    const r = await runRaw(host, readCmd, { ...opts, timeoutS: 15 });
    if (r.cancelled) throw new Error("客户端取消了调用，主机可能正在重启。");
    if (fw && r.code === 255 && /Permission denied|Host key verification failed/.test(r.stderr)) loginError = r.stderr.trim();
    if (r.timedOut || r.code === 255 || r.code === null) return null;
    return r.code === 0 ? bootValue(r.stdout) : "";
  };
  const onTick = progressReporter(extra, wait);
  if (fw) {
    const w = await waitForFirmware(read, win ? windowsBack : (v) => v !== oldId, wait, onTick);
    if (loginError) return result(text(`主机连得上，但登录被拒绝：${loginError}。没法确认有没有重启进设置界面。`, true));
    if (w.state === "down") return result(text(`已发出重启进 BIOS/UEFI 设置的命令：约 ${w.downS} 秒后主机掉线。有没有停在设置界面，要到机器前确认。`));
    if (w.state === "booted") return result(text("主机没停在设置界面，直接回系统了。", true));
    const warning = win ? "" : `进 BIOS/UEFI 设置的标记已经设好，下一次重启会停在设置界面；不需要时以 root 运行 ${login1} SetRebootToFirmwareSetup b false 清掉。`;
    return result(text(`等了 ${wait} 秒主机一直没掉线，重启命令可能没生效。${warning}`, true));
  }
  const w = await waitForBoot(read, win ? windowsBack : oldId, wait, onTick);
  if (!w.back) return result(text(w.error, true));
  const query = win ? powershellCommand("powershell", WINDOWS_AFTER) : sh(`uptime
f=$(systemctl --failed --no-legend --plain 2>/dev/null) || f="(systemctl not found)"
echo "== failed units"
echo "\${f:-none}"`);
  const after = await runRaw(host, query, opts);
  if (win) after.stderr = decodeClixml(after.stderr);
  return result(withHeader(`重启完成：约 ${w.downS} 秒后回来，${win ? "开机时长已清零" : "boot_id 已变"}。`, formatResult(after)));
}
