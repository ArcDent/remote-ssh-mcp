import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough, type Writable } from "node:stream";
import { z } from "zod";
import { checkCommand } from "../guard.js";
import { assertHost } from "../hosts.js";
import { createLineRedactor, formatResult, redactLine, text } from "../output.js";
import { hostShells } from "../shell.js";
import {
  KILL_GRACE_S, probeHost, remoteTimeoutWrap, runSsh, sh, shQuote, type SshResult, STDERR_TRUNCATED, sudoWrap,
} from "../ssh.js";
import { handleSudoMarkers, hostArg, pickSudoPassword, sudoRefusal, type ToolFilter } from "./common.js";

const sessions = new Set<() => void>();
const hostCounts = new Map<string, number>();
const CANCEL = Buffer.from("cancel ");
let shutdownEpoch = 0;
let shutdown = new AbortController();
const cancelled = () => text("已取消建立远端 Monitor 会话。", true);

export function closeAllMonitors(): void {
  shutdownEpoch++;
  shutdown.abort();
  shutdown = new AbortController();
  for (const stop of sessions) stop();
}

interface Timers {
  connectMs?: number;
  authMs?: number;
  flushMs?: number;
}

/** 正常退出用管道传回退出码。子孙进程可能关闭 fd 4，停止时还要检查整个进程组。 */
export function monitorCommand(cmd: string, msys = false): string {
  const worker = `trap 'kill -TERM "$2" 2>/dev/null || :' EXIT
trap ':' TERM
exec 5>&1
(
  trap 'exit 143' TERM
  ${msys ? "/usr/bin/bash" : '"${SHELL:-sh}"'} -c "$1"
  echo "$?" >&4
) 4>&1 >&5 5>&- </dev/null | (
  trap '' TERM
  IFS= read -r rc || exit 143
  exit "$rc"
) 5>&-`;
  // 用一次 sleep 计宽限期，避免逐次轮询的开销累加后晚于外层 timeout 的 KILL。
  const script = `reap() {
  kill -TERM "-$pg" 2>/dev/null || kill -TERM "$watcher" 2>/dev/null
  sleep ${KILL_GRACE_S - 0.4} &
  grace=$!
  while :; do
    if ! kill -0 "$watcher" 2>/dev/null; then
      wait "$watcher" 2>/dev/null
      kill -0 "-$pg" 2>/dev/null || break
    fi
    if ! kill -0 "$grace" 2>/dev/null; then
      kill -KILL "-$pg" 2>/dev/null
      [ "$1" = stop ] && kill -KILL 0
      break
    fi
    sleep 0.1
  done
  kill -KILL "$grace" 2>/dev/null
}
stop() {
  trap '' TERM
  kill -TERM "$reader" 2>/dev/null
  reap stop
  trap - TERM
  kill -TERM "$$"
  exit 143
}
if command -v setsid >/dev/null 2>&1; then
  launcher=setsid
else
  launcher=
  set -m 2>/dev/null
  case "$-" in
    *m*) ;;
    *) echo '主机缺少 setsid，且当前 sh 无法启用独立进程组，无法保证停止监控子进程。' >&2; exit 125 ;;
  esac
fi
exec 3<&0
cat <&3 3<&- >/dev/null &
reader=$!
exec 3<&-
$launcher ${sh(worker)} sh "$1" "$reader" </dev/null &
watcher=$!
pg=$watcher
set +m 2>/dev/null
trap stop TERM
if wait "$reader" 2>/dev/null; then stop; fi
wait "$watcher"
rc=$?
if kill -0 "-$pg" 2>/dev/null; then
  trap '' TERM
  reap exit
fi
exit "$rc"`;
  return `exec ${sh(script)} sh ${shQuote(cmd)}`;
}

export function registerMonitor(server: McpServer, on: ToolFilter, timers: Timers = {}): void {
  const shells = hostShells(process.env.SSH_MCP_HOST_SHELLS);
  server.registerTool(
    "monitor_open",
    {
      description: "为客户端建立受控的远端命令实时输出流，仅供配套插件内部调用，模型不要直接调用；运行命令请用 exec。",
      inputSchema: {
        host: hostArg,
        cmd: z.string().min(1),
        sudo: z.boolean().optional(),
        timeout: z.number().int().min(1).max(1800).optional(),
      },
    },
    async ({ host, cmd, sudo, timeout = 300 }, extra) => {
      assertHost(host);
      const shell = shells.get(host);
      if (shell === "pwsh" || shell === "powershell") return text("远端 Monitor 目前只支持 Linux/POSIX 主机。", true);
      const options = { sudo, posix: true };
      const refusal = sudoRefusal(options);
      if (refusal) return text(refusal, true);
      const denied = checkCommand(cmd, undefined, false, on("reboot"));
      if (denied) return text(denied, true);
      const epoch = shutdownEpoch;
      const combined = anySignal(extra?.signal ? [extra.signal, shutdown.signal] : [shutdown.signal]);
      const opening = combined.signal;
      try {
        if (opening.aborted) return cancelled();
        const probe = await probeHost(host, undefined, opening);
        if (opening.aborted || epoch !== shutdownEpoch) return cancelled();
        if (probe.failure) return { ...formatResult(probe.failure), isError: true };
        if (!probe.timeout) return text("这台主机没有 GNU timeout，断开后无法保证停掉远端监控进程。", true);
        if (sessions.size >= 16) return text("同时最多开启 16 个远端 Monitor 会话。", true);
        if ((hostCounts.get(host) ?? 0) >= 4) return text("同一台主机最多开启 4 个远端 Monitor 会话。", true);

        return await listen(host, timers, opening, async (stdin, stdout, signal, onExit) => {
          const { pswd, stored } = pickSudoPassword(host, options);
          const timed = remoteTimeoutWrap(monitorCommand(cmd, probe.msys), timeout, probe.msys);
          const line = sudo ? sudoWrap(timed, undefined, pswd) : { cmd: timed };
          if (line.stdin) stdin.write(line.stdin);
          const r = await runSsh(host, line.cmd, {
            timeoutS: timeout, graceS: KILL_GRACE_S + 5, stdin, stdout, signal, onExit, maxStderrBytes: 64 * 1024,
          });
          if (sudo && r.code === 1) {
            r.stderr = monitorSudoStderr(handleSudoMarkers(r.stderr, host, { sentPassword: pswd !== undefined, stored }));
          }
          return r;
        });
      } finally {
        combined.dispose();
      }
    },
  );
}

/** 兼容 Node 20.0–20.2（AbortSignal.any 自 20.3 起提供）。 */
function anySignal(signals: AbortSignal[]): { signal: AbortSignal; dispose: () => void } {
  if (signals.length === 1) return { signal: signals[0], dispose: () => {} };
  if (typeof AbortSignal.any === "function") return { signal: AbortSignal.any(signals), dispose: () => {} };
  const ctrl = new AbortController();
  const abort = () => ctrl.abort();
  for (const s of signals) {
    if (s.aborted) {
      ctrl.abort();
      return { signal: ctrl.signal, dispose: () => {} };
    }
    s.addEventListener("abort", abort, { once: true });
  }
  return {
    signal: ctrl.signal,
    dispose: () => {
      for (const s of signals) s.removeEventListener("abort", abort);
    },
  };
}

function monitorSudoStderr(stderr: string): string {
  return stderr
    .replace("；用户不想存时，向用户要到密码后带 pswd 重试。", "；不想存密码文件时，远端 Monitor 不支持直接传 pswd，请改用 exec。")
    .replace("不要转给用户手动执行：向用户要到密码后带 pswd 重试。", "远端 Monitor 不支持直接传 pswd，请改用支持传 pswd 的 exec。");
}

function* report(r: SshResult) {
  const timeout = r.timeoutS;
  const slackMs = Math.min(1000, timeout * 250);
  const remoteTimeout = (r.code === 124 || r.code === 137) && (r.durationMs ?? 0) >= timeout * 1000 - slackMs;
  if (r.timedOut || r.remoteTimedOut || remoteTimeout) {
    yield `[monitor timeout=${timeout}s ${r.timedOut ? "本机断开 ssh" : "主机已停止命令"}]`;
  } else if (r.code !== 0) {
    yield `[monitor exit=${r.code}]`;
  }
  if (!r.stderr.trim()) return;
  const lines = r.stderr.trimEnd().split(/\r?\n/);
  const partial = lines.at(-1) === STDERR_TRUNCATED ? lines.length - 2 : -1;
  for (const [i, line] of lines.entries()) yield `[stderr] ${redactLine(line, undefined, i === partial)}`;
}

// 套接字的 close 和 error 都会触发 cleanup，取消正在等 drain 或 finish 的写入。
function waitFor(stream: Writable, event: "drain" | "finish", signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    function done() {
      stream.off(event, done);
      signal.removeEventListener("abort", done);
      resolve();
    }
    stream.once(event, done);
    signal.addEventListener("abort", done, { once: true });
  });
}

async function listen(
  host: string,
  { connectMs = 300_000, authMs = 5_000, flushMs = 5_000 }: Timers,
  opening: AbortSignal,
  run: (stdin: PassThrough, stdout: Writable, signal: AbortSignal, onExit: () => void) => Promise<SshResult>,
) {
  const token = Buffer.from(randomBytes(32).toString("hex"));
  const server = createServer();
  const pending = new Set<Socket>();
  const controller = new AbortController();
  const stdin = new PassThrough();
  let client: Socket | undefined;
  let expiry: NodeJS.Timeout | undefined;
  const dir = resolve(mkdtempSync(join(tmpdir(), "mcp-mon-")));
  const socket = join(dir, "stream");
  const tokenFile = join(dir, "token");

  function stopListening() {
    clearTimeout(expiry);
    expiry = undefined;
    if (server.listening) server.close();
    // close 只停止接受新连接，已连上但还没发完令牌的也要断开。
    for (const peer of pending) peer.destroy();
  }

  function cleanup() {
    if (!sessions.delete(cleanup)) return;
    const remaining = hostCounts.get(host)! - 1;
    if (remaining) hostCounts.set(host, remaining);
    else hostCounts.delete(host);
    stopListening();
    stdin.end();
    controller.abort();
    client?.destroy();
    rmSync(dir, { recursive: true, force: true });
  }

  async function start(peer: Socket, cancel: boolean) {
    pending.delete(peer);
    client = peer;
    const { signal } = controller;
    const send = (s: string) => {
      if (signal.aborted || peer.writableEnded || peer.destroyed) return;
      if (!peer.write(`${s}\n`)) return waitFor(peer, "drain", signal);
    };
    const startFlush = () => {
      if (!signal.aborted) expiry ??= setTimeout(() => peer.destroy(), flushMs);
    };
    try {
      stopListening();
      unlinkSync(tokenFile);
      if (cancel) return cleanup();
      const stdout = createLineRedactor(send);
      const r = await run(stdin, stdout, signal, startFlush);
      if (signal.aborted) return;
      startFlush();
      if (!stdout.writableFinished) await waitFor(stdout, "finish", signal);
      if (signal.aborted) return;
      for (const line of report(r)) {
        if (signal.aborted) break;
        await send(line);
      }
    } catch (e) {
      send(`[stderr] ${redactLine(String(e))}`);
    } finally {
      if (!peer.destroyed) {
        startFlush();
        peer.end(); // 等 close 再释放名额和目录。
      }
    }
  }

  server.on("error", cleanup);
  server.on("connection", (peer) => {
    pending.add(peer);
    const deadline = setTimeout(() => peer.destroy(), authMs);
    const disconnect = () => {
      clearTimeout(deadline);
      pending.delete(peer);
      if (client === peer) cleanup();
    };
    peer.on("error", disconnect);
    peer.on("close", disconnect);
    let input = Buffer.alloc(0);
    peer.on("data", function authenticate(data: Buffer) {
      if (input.length + data.length > 256) return peer.destroy();
      input = Buffer.concat([input, data]);
      const end = input.indexOf("\n");
      if (end < 0) return;
      const cancel = input.subarray(0, CANCEL.length).equals(CANCEL);
      const supplied = input.subarray(cancel ? CANCEL.length : 0, end);
      if (!server.listening || supplied.length !== token.length || !timingSafeEqual(supplied, token)) return peer.destroy();
      clearTimeout(deadline);
      peer.off("data", authenticate);
      void start(peer, cancel);
    });
  });

  sessions.add(cleanup);
  hostCounts.set(host, (hostCounts.get(host) ?? 0) + 1);
  try {
    chmodSync(dir, 0o700);
    writeFileSync(tokenFile, token, { mode: 0o600 });
    server.listen(socket);
    await once(server, "listening", { signal: opening });
    if (opening.aborted) {
      cleanup();
      return cancelled();
    }
    chmodSync(socket, 0o600);
    expiry = setTimeout(cleanup, connectMs);
    return text(JSON.stringify({ socket, tokenFile }));
  } catch (e) {
    cleanup();
    if (opening.aborted) return cancelled();
    throw e;
  }
}
