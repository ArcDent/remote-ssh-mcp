import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { checkCommand, stdinIsScript } from "../guard.js";
import { assertHost, listHosts } from "../hosts.js";
import { formatResult, formatSections, text } from "../output.js";
import { decodeClixml, hostShells, powershellCommand, SHELLS, type Shell } from "../shell.js";
import { clampTimeout } from "../ssh.js";
import {
  connArg, hostArg, inContainer, maxCharsArg, pickSudoPassword, progressReporter, runRaw, sudoArgs, sudoRefusal, timeoutArg,
  type ToolExtra, type ToolFilter,
} from "./common.js";

const MAX_CMDS = 10;
/** 每次调用的主机数 × 命令数上限；每段运行占一个 ssh 会话。 */
const MAX_RUNS = 20;
const LABEL = /^[\w.-]{1,32}$/;

const inputSchema = {
  host: z.union([hostArg, z.array(hostArg).min(1)]).describe("主机别名；传数组则在几台主机上同时执行"),
  cmd: z.string().optional(),
  cmds: z
    .record(z.string(), z.string()).optional()
    .describe(
      `最多 ${MAX_CMDS} 条互不依赖的命令同时执行，如 {"ps":"docker ps","disk":"df -h /"}；` +
        "结果按标签分段，各带退出码。有先后依赖的步骤写进同一条 cmd",
    ),
  stdin: z
    .string().optional()
    .describe('传给 cmd 的标准输入，脚本放这里就不用处理引号：cmd 写 "python3 -"、"sh -s" 或 "sqlite3 -readonly x.db"'),
  container: z.string().optional().describe("在这个 docker 容器里执行"),
  shell: z
    .enum(SHELLS).optional()
    .describe("默认 posix，主机列表里标了 shell 的主机用标的那个。PowerShell 脚本以 base64 编码传送，不受引号影响"),
  timeout: timeoutArg,
  max_chars: maxCharsArg,
  redact: z.boolean().optional().describe("给输出里的密钥值打码（password=、token:、Bearer ...），默认 true"),
  sudo: sudoArgs.sudo.describe("以 root 身份运行，家目录也换成 root 的；sudo 要密码而服务没存时再传 pswd"),
  pswd: sudoArgs.pswd.describe("sudo 要的密码，一般是登录用户自己的；只试一次。服务存了这台主机的密码时会自动用，不用传"),
  conn: connArg.describe(
    "这次单独改连接参数，只能配一台主机：port、user、identity（本机私钥路径，只用这把）、jump（跳板，须是上面的别名）、" +
      "hostname（改连的地址，对端主机密钥须和该别名记录的一致）、password（密码登录，只试一次）",
  ),
};

type ExecArgs = z.infer<z.ZodObject<typeof inputSchema>>;

export function registerExec(server: McpServer, on: ToolFilter): void {
  const shells = hostShells(process.env.SSH_MCP_HOST_SHELLS);
  server.registerTool(
    "exec",
    {
      description:
        "在主机上执行命令，效果同 `ssh <host> '<cmd>'`；cmd 不用带最外层的引号。可用主机：" +
        listHosts().map((h) => (shells.has(h) ? `${h} (${shells.get(h)})` : h)).join(", ") +
        (on("reboot") ? "。重启主机，包括 Windows 和重启进 BIOS，都用 reboot 工具。" : ""),
      inputSchema,
      // Claude Code 开场就加载这个工具，省掉先搜索的一轮
      _meta: { "anthropic/alwaysLoad": true },
    },
    (args, extra) => exec(args, extra, shells, on),
  );
}

interface Run {
  host: string;
  label: string;
  cmd: string;
  shell: Shell;
}

async function exec(a: ExecArgs, extra: ToolExtra, shells: Map<string, Shell>, on: ToolFilter): Promise<CallToolResult> {
  const hosts = typeof a.host === "string" ? [a.host] : [...new Set(a.host)];
  for (const h of hosts) assertHost(h);
  if ((a.cmd === undefined) === (a.cmds === undefined)) return text("cmd 和 cmds 必须且只能传一个。", true);
  const entries: [string, string][] = a.cmds ? Object.entries(a.cmds) : [["", a.cmd!]];
  if (a.cmds) {
    if (entries.length < 1 || entries.length > MAX_CMDS) return text(`cmds 要有 1 到 ${MAX_CMDS} 条命令。`, true);
    const bad = entries.find(([label]) => !LABEL.test(label));
    if (bad) return text(`标签「${bad[0]}」不合法：只能用 1 到 32 个字母、数字或 _ . -`, true);
  }
  if (a.stdin !== undefined && a.cmds) return text("stdin 只能配 cmd，不能配 cmds。", true);
  if (a.conn && hosts.length > 1) return text("conn 只能配一台主机。", true);
  if (a.container !== undefined && (!a.container.trim() || a.container.startsWith("-"))) return text("container 要写容器名或 ID。", true);
  const targets = hosts.map((host) => ({ host, shell: a.shell ?? shells.get(host) ?? "posix" }));
  const runs: Run[] = targets.flatMap((t) => entries.map(([label, cmd]) => ({ ...t, label, cmd })));
  if (runs.length > MAX_RUNS) return text(`要跑的段数太多（${runs.length}）：主机数 × 命令数最多 ${MAX_RUNS}。`, true);
  if (a.container && runs.some((r) => r.shell !== "posix")) return text("container 只支持 shell posix。", true);
  const badSudo = runs.map((r) => sudoRefusal({ sudo: a.sudo, pswd: a.pswd, posix: r.shell === "posix" })).find(Boolean);
  if (badSudo) return text(badSudo, true);
  const name = (r: Run) => (hosts.length > 1 && a.cmds ? `${r.host}/${r.label}` : hosts.length > 1 ? r.host : r.label);
  const rebootTool = on("reboot") && !a.container;
  for (const r of runs) {
    const ps = r.shell !== "posix";
    const refusal =
      checkCommand(r.cmd, undefined, ps, rebootTool) ??
      (a.stdin !== undefined && !ps && stdinIsScript(r.cmd) ? checkCommand(a.stdin, undefined, ps, rebootTool) : null);
    if (refusal) return text(runs.length > 1 ? `${name(r)}：${refusal}` : refusal, true);
  }
  const lines = runs.map((r) => remote(r, a.container));
  const timeoutS = clampTimeout(a.timeout);
  const onTick = progressReporter(extra, timeoutS);
  const access = { sudo: a.sudo, pswd: a.pswd, conn: a.conn };
  const verify = targets.filter(({ host }) => {
    const { pswd } = pickSudoPassword(host, access);
    return entries.length > 1 && (pswd !== undefined || a.conn?.password !== undefined);
  });
  // 同一台主机的各段共享一次验证，免得并发试错锁住账号。
  const checks = new Map(verify.map(({ host, shell }) => [host, runRaw(host, "exit 0", {
    ...access, timeoutS: 30, signal: extra.signal, posix: shell === "posix",
  })]));
  const results = await Promise.all(
    runs.map(async (r, i) => {
      const check = await checks.get(r.host);
      if (check && check.code !== 0) return check;
      const res = await runRaw(r.host, lines[i], {
        ...access, timeoutS, stdin: a.stdin, extra, onTick, posix: r.shell === "posix",
      });
      return r.shell === "posix" ? res : { ...res, stderr: decodeClixml(res.stderr) };
    }),
  );
  if (runs.length === 1 && !a.cmds) return formatResult(results[0], a.max_chars, a.redact);
  return formatSections(runs.map((r, i) => ({ label: name(r), result: results[i] })), a.max_chars, a.redact);
}

/**
 * 生成交给主机登录 shell 的命令行。主机端的 timeout 包装是 POSIX shell 写法，PowerShell 命令只在
 * MSYS 主机上加（见 runRaw）。
 */
function remote(r: Run, container?: string): string {
  if (r.shell !== "posix") return powershellCommand(r.shell, r.cmd);
  return inContainer(r.cmd, container);
}
