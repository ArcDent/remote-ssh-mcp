import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runRaw } from "../src/tools/common.js";
import { firewall } from "../src/tools/firewall.js";

vi.mock(import("../src/tools/common.js"), async (original) => ({ ...await original(), runRaw: vi.fn() }));
const raw = vi.mocked(runRaw);
const reply = (stdout: string, code = 0) => raw.mockResolvedValueOnce({ code, stdout, stderr: "", timedOut: false, timeoutS: 60 });
beforeEach(() => vi.resetAllMocks());
afterEach(() => {
  for (const [, cmd] of raw.mock.calls) {
    if (cmd === "true") continue;
    const script = cmd.slice(7, -1).replaceAll("'\\''", "'");
    const undo = script.match(/<<MCP_PATH\n([\s\S]*?)\nMCP_PATH\n.*\n([\s\S]*?)\nMCP_UNDO/);
    const inner = [...script.matchAll(/unshare -n sh -c '([^']+)'/g)].map((m) => m[1]);
    for (const s of [script, ...inner, undo?.slice(1).join("\n")]) if (s) expect(spawnSync("sh", ["-n", "-c", s]).status).toBe(0);
  }
});

it("同时传 content 和 edits 不连主机，只查看时不挂定时还原", async () => {
  expect((await firewall({ host: "a", content: "", edits: [{ old: "a", new: "b" }] })).isError).toBe(true);
  expect(raw).not.toHaveBeenCalled();
  reply("规则");
  await firewall({ host: "a" });
  expect(raw.mock.calls[0][1]).toContain("ss -Hltnup");
  expect(raw.mock.calls[0][1]).toContain("LC_ALL=C ufw status");
  expect(raw.mock.calls[0][1]).toContain("/etc/nftables.conf 在隔离环境里加载不了，没法核对。");
  expect(raw.mock.calls[0][1]).not.toContain("systemd-run");
});

it("登录失败时说明新规则已生效", async () => {
  reply("/run/mcp-undo.test"); reply("Permission denied", 255); reply("");
  const r = await firewall({ host: "a", content: "rules" });
  expect(r.content[0]).toMatchObject({ text: "新规则生效后，从本机登录不上：Permission denied\n已还原。" });
});

it("候选走标准输入，登录成功才备份、写文件和启用服务", async () => {
  reply("tcp dport 22 accept\n"); reply("/run/mcp-undo.test\n"); reply(""); reply("已写入");
  await firewall({ host: "a", edits: [{ old: "22", new: "2222" }] });
  const [, [, first, options], [, login, verify], [, commit]] = raw.mock.calls;
  expect(options?.stdin).toBe("tcp dport 2222 accept\n");
  expect(first).toContain("nft add table inet mcp_probe");
  expect(first).toContain('load_table "$d/candidate"');
  expect(first).toContain('load_table "$d/running"');
  expect(first).not.toContain("nft -f /etc/nftables.conf");
  expect(first).toContain("/etc/nftables.conf 刚被别的操作改过，请重试。");
  expect(first.indexOf('cmp -s "$d/candidate" "$d/twice"')).toBeGreaterThan(0);
  expect(first.indexOf('cmp -s "$d/candidate" "$d/twice"')).toBeLessThan(first.indexOf(': > "$d/pending"'));
  expect(first).not.toContain("bk \"$p\"");
  expect(login).toBe("true");
  expect(verify?.conn).toEqual({});
  expect(commit).toContain('bk "$p" firewall');
  expect(commit.indexOf("daemon-reload")).toBeLessThan(commit.indexOf("enable --now nftables"));
});

it("文件和运行规则都没变时跳过登录和提交", async () => {
  reply("", 40);
  expect((await firewall({ host: "a", content: "same" })).isError).toBeFalsy();
  expect(raw).toHaveBeenCalledTimes(1);
});
