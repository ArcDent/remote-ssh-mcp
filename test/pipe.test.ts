import { spawn } from "node:child_process";
import { once } from "node:events";
import { createReadStream, chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { text } from "node:stream/consumers";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { expect, it, vi } from "vitest";
import { probeHost } from "../src/ssh.js";
import * as common from "../src/tools/common.js";
import { registerExec } from "../src/tools/exec.js";
import { registerPipe } from "../src/tools/pipe.js";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, createReadStream: vi.fn(fs.createReadStream) };
});
vi.mock("../src/hosts.js", () => ({ assertHost: vi.fn(), listHosts: () => ["src", "dst"] }));
vi.mock(import("../src/ssh.js"), async (original) => ({ ...await original(), probeHost: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: vi.fn(() => { throw new Error("不该启动 ssh"); }), spawnSync: vi.fn() }));

it.each([
  ["pipe 来源", registerPipe, { from: { host: "src", cmd: "cat", sudo: true }, to: { host: "dst", cmd: "cat" } }],
  ["exec 第二台主机", registerExec, { host: ["dst", "src"], cmd: "true", sudo: true }],
] as const)("%s 的密码文件权限不对时，不启动任何 ssh", async (_, register, args) => {
  const dir = mkdtempSync(join(tmpdir(), "ssh-mcp-precheck-"));
  try {
    vi.stubEnv("SSH_MCP_SUDO_PW_DIR", dir);
    const file = join(dir, "src");
    writeFileSync(file, "test");
    chmodSync(file, 0o644);
    const registerTool = vi.fn();
    register({ registerTool } as unknown as McpServer, () => true);
    const handle = registerTool.mock.calls[0][2];
    await expect(handle(args, { signal: new AbortController().signal })).rejects.toThrow(`sudo 密码文件 ${file} 的权限是 644`);
    expect(spawn).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("pipe 两端预检透传取消信号，去处取消时不启动传输", async () => {
  const registerTool = vi.fn();
  registerPipe({ registerTool } as unknown as McpServer, () => true);
  const signal = new AbortController().signal;
  vi.mocked(probeHost).mockResolvedValueOnce({ os: "Linux", timeout: false, msys: false })
    .mockResolvedValueOnce({ os: "", timeout: false, msys: false, failure: {
      code: null, stdout: "", stderr: "", timedOut: false, timeoutS: 15, cancelled: true,
    } });
  const result = await registerTool.mock.calls[0][2]({
    from: { host: "src", cmd: "cat" }, to: { host: "dst", cmd: "cat", conn: { port: 2222 } },
  }, { signal });
  expect(probeHost).toHaveBeenNthCalledWith(1, "src", { args: [], password: undefined }, signal);
  expect(probeHost).toHaveBeenNthCalledWith(2, "dst", { args: ["-p", "2222"], password: undefined }, signal);
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain("取消");
  expect(spawn).not.toHaveBeenCalled();
});

const ok = { code: 0, stdout: "", stderr: "", timedOut: false, timeoutS: 60 };
const from = { host: "src", cmd: "cat" };
const to = { host: "dst", cmd: "cat > target" };
function transfer(input: typeof from | { file: string }) {
  const registerTool = vi.fn();
  registerPipe({ registerTool } as unknown as McpServer, () => true);
  vi.mocked(probeHost).mockResolvedValue({ os: "Linux", timeout: false, msys: false });
  return registerTool.mock.calls[0][2]({ from: input, to }, { signal: new AbortController().signal });
}

it.each([
  { code: 1, stderr: "sudo 拒绝" }, { code: 255, stderr: "连接断开" },
  { code: null, timedOut: true }, { code: null, cancelled: true },
])("来源没有输出就失败时不运行去处：%j", async (failure) => {
  const run = vi.spyOn(common, "runRaw").mockImplementation(async (_, _cmd, opts) => {
    opts?.stdout?.end();
    await new Promise<void>((resolve) => setImmediate(resolve));
    return { ...ok, ...failure };
  });
  try {
    const r = await transfer(from);
    expect(run).toHaveBeenCalledExactlyOnceWith("src", "cat", expect.anything());
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/^来源没有输出就失败了，去处的命令没有运行。\n/);
    expect(r.content[0].text).toContain(failure.stderr ?? (failure.timedOut ? "超时" : "取消"));
  } finally { run.mockRestore(); }
});

it("来源输出首块后就启动去处，首块超过缓冲区也不丢数据", async () => {
  const first = "a".repeat(256 * 1024);
  let received = "";
  const run = vi.spyOn(common, "runRaw").mockImplementation(async (host, _, opts) => {
    if (host === "src") {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(run).toHaveBeenCalledOnce();
      const out = opts!.stdout!;
      if (!out.write(first)) await once(out, "drain");
      out.end("end");
    } else received = await text((opts!.stdin as Readable).pipe(new PassThrough()));
    return ok;
  });
  try {
    const r = await transfer(from);
    expect(received).toBe(first + "end");
    expect(r.content[0].text).toContain(`传输 ${first.length + 3} 字节`);
  } finally { run.mockRestore(); }
});

it("同一台主机上最多同时开 4 个来源，去处总能分到连接名额", async () => {
  let running = 0, most = 0;
  const run = vi.spyOn(common, "runRaw").mockImplementation(async (host, _, opts) => {
    if (host === "src") {
      most = Math.max(most, ++running);
      await new Promise<void>((resolve) => setImmediate(resolve));
      opts!.stdout!.end("数据");
      running--;
    } else await text(opts!.stdin as Readable);
    return ok;
  });
  try {
    const all = await Promise.all(Array.from({ length: 10 }, () => transfer(from)));
    expect(all.every((r) => r.content[0].text.startsWith("传输 6 字节"))).toBe(true);
    expect(most).toBe(4);
  } finally { run.mockRestore(); }
});

it.each(["", "本机内容"])("成功读取本机文件后去处收到完整输入：%j", async (data) => {
  const dir = mkdtempSync(join(tmpdir(), "ssh-mcp-pipe-"));
  const file = join(dir, "source");
  writeFileSync(file, data);
  const sink = vi.spyOn(common, "runRaw").mockImplementation(async (_, _cmd, opts) => {
    expect(await text(opts!.stdin as Readable)).toBe(data);
    return ok;
  });
  try {
    const r = await transfer({ file });
    expect(sink).toHaveBeenCalledOnce();
    expect(r.content[0].text).toContain(`传输 ${Buffer.byteLength(data)} 字节`);
  } finally {
    sink.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("本机文件首块一直没读到时按时停止，不启动去处", async () => {
  vi.useFakeTimers();
  const stream = new Readable({ read() {} });
  vi.mocked(createReadStream).mockReturnValueOnce(stream as ReturnType<typeof createReadStream>);
  const sink = vi.spyOn(common, "runRaw").mockResolvedValue(ok);
  try {
    const pending = transfer({ file: "test/pipe.test.ts" });
    await vi.advanceTimersByTimeAsync(60_000);
    const r = await pending;
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("读取本机文件超时");
    expect(stream.destroyed).toBe(true);
    expect(sink).not.toHaveBeenCalled();
  } finally { sink.mockRestore(); vi.useRealTimers(); }
});

it.each(["before", "precheck", "readLocal"])("本机 256 KiB 文件在 %s 取消时立即结束，不打开文件", async (when) => {
  const dir = mkdtempSync(join(tmpdir(), "ssh-mcp-cancel-file-"));
  const file = join(dir, "large");
  writeFileSync(file, Buffer.alloc(256 * 1024));
  const controller = new AbortController();
  const registerTool = vi.fn();
  registerPipe({ registerTool } as unknown as McpServer, () => true);
  vi.mocked(createReadStream).mockClear();
  vi.mocked(probeHost).mockImplementationOnce(async () => {
    if (when === "precheck") controller.abort();
    return { os: "Linux", timeout: false, msys: false };
  });
  const sink = vi.spyOn(common, "runRaw").mockResolvedValue({
    code: null, stdout: "", stderr: "", timedOut: false, timeoutS: 60, cancelled: true,
  });
  const any = AbortSignal.any;
  const combine = vi.spyOn(AbortSignal, "any").mockImplementationOnce((signals) => {
    if (when === "readLocal") controller.abort();
    return any(signals);
  });
  if (when === "before") controller.abort();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const pending = registerTool.mock.calls[0][2]({ from: { file }, to: { host: "dst", cmd: "cat" } }, { signal: controller.signal });
    const result = await Promise.race([pending, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("取消后的 pipe 挂起")), 1000);
    })]);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("取消");
    expect(createReadStream).not.toHaveBeenCalled();
    if (when === "readLocal") expect(result.content[0].text).toContain("传输中途停止，文件没读完");
    expect(sink).not.toHaveBeenCalled();
  } finally {
    clearTimeout(timer);
    for (const result of vi.mocked(createReadStream).mock.results) if (result.type === "return") result.value.destroy();
    sink.mockRestore(); combine.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});
