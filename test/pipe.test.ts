import { spawn } from "node:child_process";
import { createReadStream, chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    else expect(sink).not.toHaveBeenCalled();
  } finally {
    clearTimeout(timer);
    for (const result of vi.mocked(createReadStream).mock.results) if (result.type === "return") result.value.destroy();
    sink.mockRestore(); combine.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});
