import { once } from "node:events";
import { createReadStream, readFileSync, statSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { checkCommand, stdinIsScript } from "../guard.js";
import { assertHost } from "../hosts.js";
import { formatResult, formatSections, text, withHeader } from "../output.js";
import { clampTimeout, connArgs, Gate, localFile, MAX_SESSIONS_PER_HOST, probeHost, type SshResult, Tap } from "../ssh.js";
import {
  connArg, hostArg, maxCharsArg, pickSudoPassword, progressReporter, runRaw, sudoArgs, sudoRefusal, timeoutArg, type ToolExtra,
  type ToolFilter,
} from "./common.js";

/** 去处从标准输入读脚本时，本机来源文件最多多少字节；脚本要先读进来过危险命令检查。 */
const MAX_SCRIPT_BYTES = 1024 * 1024;

const endArg = { host: hostArg, cmd: z.string(), ...sudoArgs, conn: connArg };
const inputSchema = {
  from: z
    .union([z.strictObject(endArg), z.strictObject({ file: z.string().min(1) })])
    .describe("来源：{host, cmd} 取这条命令的标准输出；或 {file} 读本机文件"),
  to: z.strictObject(endArg).describe("去处：{host, cmd}，数据作为这条命令的标准输入"),
  timeout: timeoutArg,
  max_chars: maxCharsArg,
  redact: z.boolean().optional(),
};

type PipeArgs = z.infer<z.ZodObject<typeof inputSchema>>;

export function registerPipe(server: McpServer, on: ToolFilter): void {
  if (on("pipe")) server.registerTool(
    "pipe",
    {
      description:
        "把来源的数据直接接到主机上命令的标准输入，效果同 `ssh A '<cmd>' | ssh B '<cmd>'`，数据只经过本机内存、不落盘。" +
        '如 from {"host":"a","cmd":"tar -C /etc -cf - nginx"}、to {"host":"b","cmd":"mkdir -p /backup/etc && tar -C /backup/etc -xf -"}。' +
        "两端各自可带 sudo、pswd、conn，用法同 exec。返回两端的退出码、传输的字节数和 sha256。",
      inputSchema,
    },
    (a, extra) => pipe(a, extra, on("reboot")),
  );
}

/** 来源要等去处来读才会结束，去处又要等连接名额。来源最多占一半，免得同一台主机上的几次传输互相等死。 */
const sources = new Map<string, Gate>();

async function pipe(a: PipeArgs, extra: ToolExtra, rebootTool: boolean): Promise<CallToolResult> {
  const from = "host" in a.from ? a.from : undefined;
  const file = "file" in a.from ? localFile(a.from.file) : undefined;
  if (file === null) return text(`from.file 要是本机上的普通文件：${"file" in a.from ? a.from.file : ""}`, true);
  const ends = from ? [from, a.to] : [a.to];
  for (const e of ends) {
    assertHost(e.host);
    const refusal = sudoRefusal(e) ?? checkCommand(e.cmd, undefined, false, rebootTool);
    if (refusal) return text(refusal, true);
    pickSudoPassword(e.host, e);
  }
  if (stdinIsScript(a.to.cmd)) {
    if (!file) return text("to.cmd 从标准输入读脚本时，来源只能是本机文件，这样才能先检查脚本里的命令。", true);
    if (statSync(file).size > MAX_SCRIPT_BYTES) return text("to.cmd 从标准输入读脚本时，脚本不能超过 1 MB。", true);
    const refusal = checkCommand(readFileSync(file, "utf8"), undefined, false, rebootTool);
    if (refusal) return text(refusal, true);
  }
  const noOutput = (r: SshResult) => withHeader("来源没有输出就失败了，去处的命令没有运行。", {
    ...formatResult(r, a.max_chars, a.redact), isError: true,
  });
  // 两端都先连上再开始传，连不上时能说清是哪台。
  for (const e of ends) {
    const probe = await probeHost(e.host, connArgs(e.host, e.conn ?? {}), extra.signal);
    if (probe.failure) {
      const r = formatResult(probe.failure, a.max_chars, a.redact);
      return probe.failure.cancelled ? r : withHeader(`连不上 ${e.host}，没有开始传。`, r);
    }
  }

  const slot = from && (sources.get(from.host) ?? new Gate(MAX_SESSIONS_PER_HOST / 2));
  if (slot) sources.set(from.host, slot);
  if (!(slot ? await slot.enter(extra.signal) : !extra.signal?.aborted)) return formatResult({
    code: null, stdout: "", stderr: "", timedOut: false, timeoutS: clampTimeout(a.timeout), cancelled: true, durationMs: 0,
  }, a.max_chars, a.redact);

  const timeoutS = clampTimeout(a.timeout);
  const onTick = progressReporter(extra, timeoutS);
  const tap = new Tap();
  const readable = once(tap, "readable");
  // 去处先结束时停掉来源，免得来源的输出没人读，一直等到超时。
  const stopFrom = new AbortController();
  const signal = extra.signal ? AbortSignal.any([extra.signal, stopFrom.signal]) : stopFrom.signal;
  let fromDone = false;
  const source = (
    from
      ? runRaw(from.host, from.cmd, {
          timeoutS, stdout: tap, extra, signal, onTick, sudo: from.sudo, pswd: from.pswd, conn: from.conn,
        })
      : readLocal(file!, tap, timeoutS, signal)
  ).then((r) => {
    fromDone = true;
    if (!tap.writableEnded) tap.end();
    return r;
  }).finally(() => slot?.leave());
  // readable 不取走首块，空流结束也会触发它。此时得等退出码，否则 cat > 文件会清空目标。
  await Promise.race([readable, source]);
  if (!tap.bytes) {
    const r = await source;
    if (signal.aborted) return noOutput({ ...r, cancelled: true });
    if (r.code !== 0 || r.timedOut || r.remoteTimedOut || r.cancelled) return noOutput(r);
  }
  const sink = runRaw(a.to.host, a.to.cmd, {
    timeoutS, stdin: tap, extra, onTick, sudo: a.to.sudo, pswd: a.to.pswd, conn: a.to.conn,
  }).then((r) => {
    if (!fromDone) stopFrom.abort();
    return r;
  });
  let [src, dst] = await Promise.all([source, sink]);
  if (src.cancelled && !extra.signal?.aborted) {
    src = { ...src, cancelled: false, stderr: `${src.stderr}去处先结束了，来源被停掉\n` };
  }

  const res = formatSections(
    [
      { label: `from ${from ? from.host : (a.from as { file: string }).file}`, result: src },
      { label: `to ${a.to.host}`, result: dst },
    ],
    a.max_chars,
    a.redact,
  );
  return withHeader(`传输 ${tap.bytes} 字节，sha256=${tap.sha256()}`, res);
}

/** 把本机文件写进 tap；结果按 SshResult 的样子返回，好和去处的结果一起格式化。 */
function readLocal(file: string, tap: Tap, timeoutS: number, signal: AbortSignal): Promise<SshResult> {
  if (signal.aborted) return Promise.resolve({
    code: 1, stdout: "", stderr: "传输中途停止，文件没读完\n", timedOut: false, timeoutS, durationMs: 0,
  });
  const started = Date.now();
  return new Promise((resolve) => {
    const rs = createReadStream(file);
    const done = (code: number, stderr = "") => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      resolve({ code, stdout: "", stderr, timedOut: false, timeoutS, durationMs: Date.now() - started });
    };
    const stop = () => {
      rs.destroy();
      done(1, signal.aborted ? "传输中途停止，文件没读完\n" : `读取本机文件超时（上限 ${timeoutS} 秒）。\n`);
    };
    // 首块到达前，去处的超时还没有开始计时。
    const timer = setTimeout(stop, timeoutS * 1000);
    rs.once("data", () => clearTimeout(timer));
    signal.addEventListener("abort", stop, { once: true });
    rs.on("error", (e) => done(1, `${e.message}\n`));
    rs.on("end", () => done(0));
    rs.pipe(tap);
  });
}
