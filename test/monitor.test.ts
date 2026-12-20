import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { KILL_GRACE_S, probeHost, remoteTimeoutWrap, runSsh, SUDO_BAD_PW, SUDO_NEED_PW } from "../src/ssh.js";
import { pickSudoPassword } from "../src/tools/common.js";
import { closeAllMonitors, monitorCommand, registerMonitor } from "../src/tools/monitor.js";

const spawn = vi.fn((_cmd: string, _args: string[]) => {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
    finish(code: number) {
      child.emit("exit", code);
      child.stdout.once("end", () => child.emit("close", code));
      child.stderr.end();
      child.stdout.end();
    },
  });
  return child;
});
vi.mock("node:child_process", () => ({ spawn: (cmd: string, args: string[]) => spawn(cmd, args) }));
vi.mock(import("node:fs"), async (original) => {
  const fs = await original();
  return { ...fs, mkdtempSync: vi.fn(fs.mkdtempSync) };
});
vi.mock("../src/hosts.js", () => ({
  assertHost(host: string) {
    if (host !== "box") throw new Error("未知主机");
  },
}));
vi.mock(import("../src/ssh.js"), async (original) => ({ ...await original(), probeHost: vi.fn() }));

const linux = { os: "Linux", timeout: true, msys: false };
beforeEach(() => {
  spawn.mockClear();
  vi.mocked(mkdtempSync).mockClear();
  vi.mocked(probeHost).mockReset().mockResolvedValue(linux);
  vi.stubEnv("SSH_MCP_SUDO_PW_DIR", undefined);
  vi.stubEnv("SSH_MCP_HOST_SHELLS", undefined);
  vi.stubEnv("SSH_MCP_ALLOW_POWER", undefined);
});
afterEach(() => {
  closeAllMonitors();
  vi.unstubAllEnvs();
});

async function setup(timers = {}) {
  const server = new McpServer({ name: "server", version: "1" });
  registerMonitor(server, () => false, timers);
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  onTestFinished(() => client.close());
  return async (args = {}, signal?: AbortSignal) => {
    const r = await client.callTool({ name: "monitor_open", arguments: { host: "box", cmd: "uptime", ...args } }, undefined, { signal });
    return { error: r.isError, text: (r.content as { text: string }[])[0].text };
  };
}

async function open(args = {}, timers = {}) {
  const call = await setup(timers);
  const result = await call(args);
  expect(result.error, result.text).toBeFalsy();
  const { socket, tokenFile } = JSON.parse(result.text);
  return { socket, tokenFile, dir: dirname(socket), token: readFileSync(tokenFile, "utf8") };
}

async function receive(args = {}, timers = {}) {
  return authenticate(await open(args, timers));
}

async function authenticate({ socket, token, dir }: Awaited<ReturnType<typeof open>>) {
  const peer = connect(socket).setEncoding("utf8");
  let data = "";
  peer.on("data", (s) => { data += s; });
  const closed = once(peer, "close").then(() => data);
  peer.write(token + "\n");
  await vi.waitFor(() => expect(spawn).toHaveReturned());
  return { peer, dir, closed, child: spawn.mock.results[0].value as ReturnType<typeof spawn> };
}

it("先校验输入、别名、登录 shell 和危险命令，再探测主机", async () => {
  const call = await setup();
  for (const args of [{ host: ["box"] }, { cmd: "" }, { timeout: 1801 }]) {
    expect((await call(args)).error).toBe(true);
  }
  expect((await call({ host: "unknown" })).text).toContain("未知主机");
  expect((await call({ cmd: "reboot" })).text).toContain("已拦截");
  vi.stubEnv("SSH_MCP_HOST_SHELLS", "box=pwsh");
  const windows = await setup();
  expect(await windows()).toEqual({ error: true, text: "远端 Monitor 目前只支持 Linux/POSIX 主机。" });
  expect(probeHost).not.toHaveBeenCalled();
});

it("探测失败或主机没有 timeout 时直接报错", async () => {
  const call = await setup();
  vi.mocked(probeHost).mockResolvedValueOnce({
    ...linux, failure: { code: 255, timedOut: false, stdout: "", stderr: "offline", timeoutS: 15 },
  }).mockResolvedValueOnce({ ...linux, timeout: false });
  expect(await call()).toEqual({ error: true, text: expect.stringContaining("offline") });
  expect(await call()).toEqual({ error: true, text: "这台主机没有 GNU timeout，断开后无法保证停掉远端监控进程。" });
  expect(spawn).not.toHaveBeenCalled();
});

it.each(["取消请求", "关闭全部监控"])("探测期间%s，迟到的探测结果不会建立监听或占用名额", async (action) => {
  const call = await setup();
  const controller = new AbortController();
  let finish!: (result: typeof linux) => void;
  vi.mocked(probeHost).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const result = call({}, controller.signal);
  await vi.waitFor(() => expect(probeHost).toHaveBeenCalledOnce());
  const signal = vi.mocked(probeHost).mock.calls[0][2];
  if (action === "取消请求") {
    controller.abort();
    await expect(result).rejects.toThrow();
  } else {
    closeAllMonitors();
  }
  await vi.waitFor(() => expect(signal?.aborted).toBe(true));
  finish(linux);
  if (action === "关闭全部监控") expect(await result).toEqual({ error: true, text: expect.stringContaining("取消") });
  await delay(0);
  expect(mkdtempSync).not.toHaveBeenCalled();
  expect(spawn).not.toHaveBeenCalled();
});

it("认证后只启动一次，实时打码，结束时按顺序写出末行、退出码和标准错误", async () => {
  const { socket, tokenFile, token, dir } = await open();
  expect(token).toMatch(/^[a-f0-9]{64}$/);
  for (const path of [dir, socket, tokenFile]) {
    expect(isAbsolute(path)).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(path === dir ? 0o700 : 0o600);
  }
  const peer = connect(socket).setEncoding("utf8");
  let received = "";
  peer.on("data", (data) => { received += data; });
  const closed = once(peer, "close");
  await once(peer, "connect");
  peer.write(token.slice(0, 8));
  expect(spawn).not.toHaveBeenCalled();
  peer.write(token.slice(8) + "\n");
  await vi.waitFor(() => expect(spawn).toHaveReturned());
  expect(existsSync(tokenFile)).toBe(false);
  expect(existsSync(socket)).toBe(false);
  expect(spawn.mock.calls[0][1].at(-1)).toContain(" 300 'exec sh -c ");
  const child = spawn.mock.results[0].value;
  child.stdout.write("日志 token=" + "abc");
  child.stdout.write("defgh\r\nlast");
  await vi.waitFor(() => expect(received).toBe("日志 token=<redacted>\n"));
  child.stderr.write("Bearer abcdefgh\n");
  child.finish(1);
  await closed;
  expect(received).toBe("日志 token=<redacted>\nlast\n[monitor exit=1]\n[stderr] Bearer <redacted>\n");
  await vi.waitFor(() => expect(existsSync(dir)).toBe(false));
  expect(spawn).toHaveBeenCalledTimes(1);
});

it("令牌错误、过长或没按时发完只拒绝当前连接，认证成功后断开其余连接", async () => {
  const { socket, token, dir } = await open({}, { authMs: 100 });
  for (const input of ["g" + token.slice(1) + "\n", "a".repeat(257), token]) {
    const invalid = connect(socket).resume();
    const rejected = once(invalid, "close");
    invalid.write(input);
    await rejected;
    expect(spawn).not.toHaveBeenCalled();
  }
  const other = connect(socket).resume();
  const rejected = once(other, "close");
  await once(other, "connect");
  const peer = connect(socket).resume();
  const closed = once(peer, "close");
  peer.write(token + "\n");
  await rejected;
  await vi.waitFor(() => expect(spawn).toHaveReturned());
  spawn.mock.results[0].value.finish(0);
  await closed;
  await vi.waitFor(() => expect(existsSync(dir)).toBe(false));
});

it("等待合法连接超时后清理目录，不运行命令", async () => {
  const { dir, socket } = await open({}, { connectMs: 100 });
  const pending = connect(socket).resume();
  const closed = once(pending, "close");
  pending.write("partial");
  await closed;
  expect(existsSync(dir)).toBe(false);
  expect(spawn).not.toHaveBeenCalled();
});

it("默认给确认框留出 5 分钟，等待期间不启动监控命令", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const { dir, socket, tokenFile } = await open();
    vi.advanceTimersByTime(299_999);
    expect(existsSync(socket)).toBe(true);
    expect(existsSync(tokenFile)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(existsSync(dir)).toBe(false);
    expect(spawn).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("取消指令只接受完整、正确的令牌，立即释放目录和主机名额，不启动 ssh", async () => {
  const { socket, token, dir, tokenFile } = await open();
  for (let i = 0; i < 3; i++) await open();
  const call = await setup();
  for (const bad of [token.slice(1), "g" + token.slice(1)]) {
    const peer = connect(socket).resume();
    const closed = once(peer, "close");
    peer.write(`cancel ${bad}\n`);
    await closed;
    expect(existsSync(tokenFile)).toBe(true);
    expect(existsSync(socket)).toBe(true);
  }
  expect((await call()).text).toContain("4 个");
  const peer = connect(socket).resume();
  const closed = once(peer, "close");
  peer.write(`cancel ${token}\n`);
  await closed;
  expect(existsSync(dir)).toBe(false);
  expect((await call()).error).toBeFalsy();
  expect(spawn).not.toHaveBeenCalled();
});

it.skipIf(!existsSync("/bin/dash"))("没有 setsid 且 dash 无法启用独立进程组时返回 125，不启动监控命令", async () => {
  const { spawn } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  const dir = mkdtempSync(join(tmpdir(), "mcp-mon-path-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  symlinkSync("/bin/dash", join(dir, "sh"));
  symlinkSync("/bin/cat", join(dir, "cat"));
  const child = spawn("/bin/dash", ["-c", monitorCommand("printf started")], {
    detached: true, env: { PATH: dir, SHELL: "/bin/dash" }, timeout: 1500,
  });
  let stdout = "", stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  expect(await once(child, "close")).toEqual([125, null]);
  expect(stderr).toContain("主机缺少 setsid，且当前 sh 无法启用独立进程组，无法保证停止监控子进程");
  expect(stdout).toBe("");
});

it("守卫不占用命令的标准输入，命令先结束时立即返回原退出码", async () => {
  const { spawn } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  const command = monitorCommand("read value || printf '%s' 'empty'; exit 37");
  const child = spawn("/bin/sh", ["-c", command], { detached: true, env: { ...process.env, SHELL: "/bin/sh" } });
  onTestFinished(() => { child.stdin.end(); });
  const exited = once(child, "close");
  let data = "";
  child.stdout.on("data", (d) => { data += d; });
  expect(await exited).toEqual([37, null]);
  expect(data).toBe("empty");
});

it("监控命令正常退出时，仍会清理留在原进程组里的后台子进程并返回原退出码", async () => {
  const { spawn } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  const command = monitorCommand(
    `python3 -c 'import subprocess; subprocess.Popen(["sh", "-c", "sleep 6; echo leaked"], close_fds=True); print("parent-done", flush=True)'`,
  );
  const child = spawn("/bin/sh", ["-c", command], { detached: true, env: { ...process.env, SHELL: "/bin/sh" } });
  onTestFinished(() => { child.stdin.end(); });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  const start = performance.now();
  expect(await once(child, "close")).toEqual([0, null]);
  expect(output).toBe("parent-done\n");
  expect(performance.now() - start).toBeLessThan(2000);
});

it("标准输入关闭后守卫能停止没有新输出的命令及其子进程", async () => {
  const { spawn } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  // 和远端 timeout 一样隔离进程组，避免向测试进程发信号。
  const command = monitorCommand("printf ready; sleep 10");
  const child = spawn("/bin/sh", ["-c", command], { detached: true, env: { ...process.env, SHELL: "/bin/sh" } });
  const exited = once(child, "close");
  await once(child.stdout, "data");
  const start = performance.now();
  child.stdin.end();
  expect(await exited).toEqual([null, "SIGTERM"]);
  expect(performance.now() - start).toBeLessThan(1500);
});

it.each([
  ["timeout", "轮询脚本"], ["EOF", "轮询脚本"],
  ["timeout", "Python close_fds"], ["EOF", "Python close_fds"],
])("%s 时 %s 先退出，仍强制停止忽略 TERM 的孙进程", async (trigger, parent) => {
  const { spawn } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  const grandchild = "trap '' TERM; echo ready; sleep 7; echo survived";
  const command = monitorCommand(parent === "轮询脚本"
    ? `while true; do sh -c "${grandchild}"; sleep 1; done`
    : `python3 -c 'import subprocess, sys; subprocess.run(["sh", "-c", sys.argv[1]], close_fds=True)' "${grandchild}"`);
  const script = trigger === "timeout" ? remoteTimeoutWrap(command, 1) : command;
  const child = spawn("/bin/sh", ["-c", script], { detached: true, env: { ...process.env, SHELL: "/bin/sh" } });
  const closed = once(child, "close");
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  await once(child.stdout, "data");
  if (trigger === "EOF") child.stdin.end();
  const [code, signal] = await closed;
  expect(output).toBe("ready\n");
  expect(signal === "SIGKILL" || code === 137).toBe(true);
}, (KILL_GRACE_S + 4) * 1000);

it.each(["TERM", "EOF"])("收到 %s 后给忽略 TERM 的命令留出宽限期，然后终止整个进程组", async (trigger) => {
  const { spawn } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  const command = monitorCommand("trap '' TERM; printf ready; sleep 10; printf leaked");
  const child = spawn("/bin/sh", ["-c", command], { detached: true, env: { ...process.env, SHELL: "/bin/sh" } });
  let output = "";
  child.stdout.on("data", (d) => { output += d; });
  const closed = once(child, "close");
  await once(child.stdout, "data");
  const start = performance.now();
  // detached 为本次测试建立独立进程组，模拟 GNU timeout 的整组 TERM。
  if (trigger === "TERM") process.kill(-child.pid!, "SIGTERM");
  else child.stdin.end();
  expect(await closed).toEqual([null, "SIGKILL"]);
  expect(performance.now() - start).toBeGreaterThanOrEqual(KILL_GRACE_S * 1000 - 500);
  expect(output).toBe("ready");
}, (KILL_GRACE_S + 3) * 1000);

it("接收端断开时立即停止 ssh 并清理目录", async () => {
  const { peer, child, dir } = await receive();
  const cmd = spawn.mock.calls[0][1].at(-1);
  expect(cmd).toContain("cat <&3");
  expect(cmd).toContain('kill -TERM "-$pg"');
  expect(child.stdin.writableEnded).toBe(false);
  peer.destroy();
  await vi.waitFor(() => expect(child.kill).toHaveBeenCalledWith("SIGTERM"));
  expect(child.stdin.writableEnded).toBe(true);
  expect(existsSync(dir)).toBe(false);
});

it("同主机第 5 个会话被拒绝，释放一个后可以重新开启", async () => {
  const { peer, dir } = await receive();
  for (let i = 0; i < 3; i++) await open();
  const call = await setup();
  expect(await call()).toEqual({ error: true, text: expect.stringContaining("4 个") });
  peer.destroy();
  await vi.waitFor(() => expect(existsSync(dir)).toBe(false));
  expect((await call()).error).toBeFalsy();
});

it("关闭全部监控时立即清理等待连接和正在运行的会话", async () => {
  const waiting = await open();
  const { child, dir, closed } = await receive();
  closeAllMonitors();
  expect(existsSync(waiting.dir)).toBe(false);
  expect(existsSync(dir)).toBe(false);
  expect(child.kill).toHaveBeenCalledWith("SIGTERM");
  await closed;
  expect(child.stdin.writableEnded).toBe(true);
});

const slowOutput = Array.from({ length: 2048 }, (_, i) => `${i} ${"message ".repeat(128)}\n`).join("") + "tail";

it("接收端暂停时子进程退出，恢复读取后末行、退出码和标准错误按顺序到达", async () => {
  const { peer, child, dir, closed } = await receive();
  peer.pause();
  child.stdout.write(slowOutput);
  child.stderr.write("done");
  // 数据已交给打码流，但它还在等接收端读取，此时 ssh 通知退出。
  child.emit("close", 2);
  await delay(100);
  expect(existsSync(dir)).toBe(true);
  peer.resume();
  expect(await closed).toBe(slowOutput + "\n[monitor exit=2]\n[stderr] done\n");
  await vi.waitFor(() => expect(existsSync(dir)).toBe(false));
});

it("接收端一直不读，刷尾超时后销毁连接并释放会话", async () => {
  const { peer, child, dir, closed } = await receive({}, { flushMs: 100 });
  peer.pause();
  child.stdout.write(slowOutput);
  child.finish(0);
  await vi.waitFor(() => expect(existsSync(dir)).toBe(false));
  peer.resume();
  expect((await closed).length).toBeLessThan(slowOutput.length);
});

it("等待连接时预存密码更新，认证后只发送新版本，被拒时停用新版本", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-test-sudo-"));
  try {
    vi.stubEnv("SSH_MCP_SUDO_PW_DIR", dir);
    writeFileSync(join(dir, "box"), "old-pw", { mode: 0o600 });
    const waiting = await open({ sudo: true });
    writeFileSync(join(dir, "box"), "test-pw");
    const { child, closed } = await authenticate(waiting);
    expect(child.stdin.read().toString()).toBe("test-pw\n");
    expect(child.stdin.writableEnded).toBe(false);
    expect(spawn.mock.calls[0][1].join(" ")).not.toContain("test-pw");
    child.stderr.write(`${SUDO_BAD_PW}\n`);
    child.finish(1);
    expect(await closed).toContain("[monitor exit=1]\n[stderr] 服务里存的 sudo 密码不对");
    expect(pickSudoPassword("box", { sudo: true })).toEqual({});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each([124, 137])("上限 1 秒时立即退出 %i 不算超时", async (code) => {
  const { child, closed } = await receive({ timeout: 1 });
  child.finish(code);
  expect(await closed).toBe(`[monitor exit=${code}]\n`);
});

it("远端到时停止命令，标准错误在单行和 64 KiB 边界都不泄漏凭据", async () => {
  const { child, closed } = await receive({ timeout: 1 });
  expect(spawn.mock.calls[0][1].at(-1)).toContain(" 1 'exec sh -c ");
  const start = "message ".repeat(2046) + "https://u:" + "hidden-value@host\n";
  const prefix = start.padEnd(65536 - 14, " ") + "\n";
  child.stderr.write(prefix + "https://u:" + "secret-value@host discard");
  await delay(1000);
  child.finish(124);
  const output = await closed;
  expect(output).toContain("[monitor timeout=1s 主机已停止命令]");
  expect(output).toContain("...[行过长已截断]");
  expect(output).toContain("[stderr] ...[stderr 已截断]");
  expect(output).not.toMatch(/hidden|sec|discard/);
});

it("同主机的第九个 ssh 在排队时取消，释放名额后也不启动", async () => {
  const running = Array.from({ length: 8 }, () => runSsh("busy", "true"));
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(8));
  const controller = new AbortController();
  const stdout = new PassThrough();
  const ninth = runSsh("busy", "queued", { signal: controller.signal, stdout, timeoutS: 7 });
  controller.abort();
  try {
    expect(await ninth).toEqual({
      code: null, stdout: "", stderr: "", timedOut: false, timeoutS: 7, cancelled: true, durationMs: 0,
    });
    expect(stdout.writableEnded).toBe(true);
    expect((await runSsh("busy", "cancelled", { signal: controller.signal })).cancelled).toBe(true);
  } finally {
    for (const child of spawn.mock.results) child.value.finish(0);
    await Promise.all(running);
  }
  expect(spawn).toHaveBeenCalledTimes(8);
});

it("标准错误按字节收集到上限并标记截断，未指定上限时原样保留", async () => {
  for (const maxStderrBytes of [5, undefined]) {
    const result = runSsh("box", "true", { maxStderrBytes });
    await vi.waitFor(() => expect(spawn).toHaveReturned());
    const child = spawn.mock.results[0].value;
    for (const chunk of ["错", "abmore", "ignored"]) child.stderr.write(chunk);
    child.finish(0);
    expect((await result).stderr).toBe(maxStderrBytes ? "错ab\n...[stderr 已截断]" : "错abmoreignored");
    spawn.mockClear();
  }
});

it("标准错误的字节上限不留下半个 UTF-8 字符", async () => {
  const result = runSsh("box", "true", { maxStderrBytes: 5 });
  await vi.waitFor(() => expect(spawn).toHaveReturned());
  const child = spawn.mock.results[0].value;
  child.stderr.write("错误");
  child.finish(0);
  expect((await result).stderr).toBe("错\n...[stderr 已截断]");
});

it("sudo 缺少预存密码时不提示给 Monitor 传 pswd", async () => {
  const { child, closed } = await receive({ sudo: true });
  child.stderr.write(`${SUDO_NEED_PW}\n`);
  child.finish(1);
  const output = await closed;
  expect(output).toContain("SSH_MCP_SUDO_PW_DIR");
  expect(output).toContain("Monitor 不支持直接传 pswd");
  expect(output).not.toContain("带 pswd 重试");
});

it("AbortSignal.any 不可用时仍能正常合并取消信号（兼容 Node 20.0–20.2）", async () => {
  const original = AbortSignal.any;
  Object.defineProperty(AbortSignal, "any", { value: undefined, configurable: true, writable: true });
  try {
    const call = await setup();
    const controller = new AbortController();
    let aborted = false;
    vi.mocked(probeHost).mockImplementationOnce((_host, _conn, signal) => new Promise((resolve) => {
      signal?.addEventListener("abort", () => {
        aborted = true;
        resolve({ os: "", timeout: false, msys: false });
      }, { once: true });
    }));
    const pending = call({}, controller.signal).catch((e: unknown) => e);
    await vi.waitFor(() => expect(probeHost).toHaveBeenCalledTimes(1));
    controller.abort();
    await pending;
    expect(aborted).toBe(true);
  } finally {
    Object.defineProperty(AbortSignal, "any", { value: original, configurable: true, writable: true });
  }
});
