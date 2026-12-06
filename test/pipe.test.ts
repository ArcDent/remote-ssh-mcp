import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { expect, it, vi } from "vitest";
import { registerExec } from "../src/tools/exec.js";
import { registerPipe } from "../src/tools/pipe.js";

vi.mock("../src/hosts.js", () => ({ assertHost: vi.fn(), listHosts: () => ["src", "dst"] }));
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
