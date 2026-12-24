import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runRaw } from "../src/tools/common.js";
import { firewall } from "../src/tools/firewall.js";

vi.mock(import("../src/tools/common.js"), async (original) => ({ ...await original(), runRaw: vi.fn() }));
const raw = vi.mocked(runRaw);
const unpack = (cmd: string) => cmd.slice(7, -1).replaceAll("'\\''", "'");
const reply = (stdout: string, code = 0) => raw.mockResolvedValueOnce({ code, stdout, stderr: "", timedOut: false, timeoutS: 60 });
beforeEach(() => vi.resetAllMocks());
afterEach(() => {
  for (const [, cmd] of raw.mock.calls) {
    if (cmd === "true") continue;
    const script = unpack(cmd);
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

it("候选走标准输入，先备份和准备临时文件，登录成功才替换原文件，再设开机加载", async () => {
  reply("tcp dport 22 accept\n"); reply("backup: /old\n"); reply(""); reply(""); reply("changed");
  const r = await firewall({ host: "a", edits: [{ old: "22", new: "2222" }] });
  expect(r.content[0]).toMatchObject({ text: "防火墙规则已生效，并写进 /etc/nftables.conf。\nbackup: /old\n已设成开机加载。" });
  const [, [, first, options], [, login, verify], [, commit], [, boot]] = raw.mock.calls;
  expect(options?.stdin).toBe("tcp dport 2222 accept\n");
  expect(first).toContain("nft add table inet mcp_probe");
  expect(first).toContain('load_table "$d/candidate"');
  expect(first).toContain('load_table "$d/running"');
  expect(first).not.toContain("nft -f /etc/nftables.conf");
  expect(first).toContain("/etc/nftables.conf 刚被别的操作改过，请重试。");
  expect(first.indexOf('cmp -s "$d/candidate" "$d/twice"')).toBeGreaterThan(0);
  expect(first.indexOf('cmp -s "$d/candidate" "$d/twice"')).toBeLessThan(first.indexOf(': > "$d/pending"'));
  expect(first).toContain('bk "$p" firewall');
  expect(first).toContain('cp -p "$p" "$t"');
  expect(first).toContain('cp -p "$d/old" /etc/nftables.conf');
  expect(first).toContain('rm -f /etc/nftables.conf');
  expect(first).toContain('nft add table inet filter; nft delete table inet filter');
  expect(login).toBe("true");
  expect(verify?.conn).toEqual({});
  expect(commit).toContain("mv -f");
  expect(commit).not.toContain("daemon-reload");
  expect(boot).toMatch(/ExecStop=[^]*daemon-reload[^]*systemctl enable nftables/);
  expect(boot).not.toContain("--now");
});

it.each([
  ["", 0, "主机没有改动。"], ["changed", 0, "规则没有变化，已设成开机加载。"],
  ["失败", 1, "规则没有变化，但开机加载没设成：失败。"],
] as const)("规则没有变化时跳过登录和提交，单独补开机加载：%s", async (out, code, message) => {
  reply("", 40); reply(out, code);
  const r = await firewall({ host: "a", content: "same" });
  expect(r.isError ?? false).toBe(code !== 0);
  expect(r.content[0]).toMatchObject({ text: message });
  expect(raw).toHaveBeenCalledTimes(2);
  expect(raw.mock.calls[1][1]).toContain("systemctl is-enabled");
});

it("edits 提交后开机加载失败不还原，提示用整份 content 重试", async () => {
  reply("old"); reply(""); reply(""); reply(""); reply("失败", 1);
  const r = await firewall({ host: "a", edits: [{ old: "old", new: "new" }] });
  expect(r.isError).toBe(true);
  expect(r.content[0]).toMatchObject({ text: "防火墙规则已生效，并写进 /etc/nftables.conf，但开机加载没设成：失败。处理后用 content 把现在的整份规则再传一次，会接着设好。" });
  expect(raw).toHaveBeenCalledTimes(5);
  expect(raw.mock.calls[4][1]).not.toContain("mcp-undo");
});

it("原文件没读全时不套用 edits", async () => {
  raw.mockResolvedValueOnce({ code: 0, stdout: "old", stderr: "", omitted: { stdout: 5 }, timedOut: false, timeoutS: 60 });
  const r = await firewall({ host: "a", edits: [{ old: "old", new: "new" }] });
  expect(r.isError).toBe(true);
  expect(r.content[0]).toMatchObject({ text: "主机配置超过 8 MB，没有读全。主机没有改动。" });
  expect(raw).toHaveBeenCalledTimes(1);
});

it("临时启用也返回成功，只有永久启用才能跳过 enable", async () => {
  reply("", 40); reply("");
  await firewall({ host: "a", content: "same" });
  const run = (state: string) => spawnSync("sh", ["-c", `id() { echo 0; }
systemctl() { case "$1" in is-enabled) echo ${state};; enable) echo "$*";; esac; }
${unpack(raw.mock.calls[1][1])}`], { encoding: "utf8" });
  expect(run("enabled-runtime")).toMatchObject({ status: 0, stdout: "enable nftables\nchanged\n" });
  expect(run("enabled")).toMatchObject({ status: 0, stdout: "" });
});

it.each([true, false])("还原先恢复运行规则，只有 mv 发生后才还原文件，原文件存在：%s", async (existed) => {
  reply("", 41);
  await firewall({ host: "a", content: "new" });
  const undo = unpack(raw.mock.calls[0][1]).split("<<'MCP_UNDO'\n")[1].split("\nMCP_UNDO")[0]
    .replaceAll("/etc/nftables.conf", "rules");
  const cwd = mkdtempSync(join(tmpdir(), "firewall-"));
  const setup = `mkdir snapshot; touch snapshot/pending snapshot/live
echo old-live > snapshot/running; echo candidate > snapshot/tmp; echo new > candidate; rm -f rules
${existed ? "echo old > snapshot/old" : ""}`;
  const run = (before: string) => spawnSync("sh", ["-c", `d=snapshot
flock() { :; }
nft() { tail -1 "$2" > live; }
${before}
${undo}`], { cwd }).status;
  const read = (name: string) => readFileSync(join(cwd, name), "utf8").trim();
  // 模拟删除已生效、但脚本来不及清理快照就中断。
  expect(run(`${setup}
echo other > rules
rm() { test -f live; command rm "$@"; case "$*" in *candidate*) return 1;; esac; }`)).toBe(1);
  expect(read("live")).toBe("old-live");
  expect(existsSync(join(cwd, "candidate"))).toBe(false);
  expect(read("rules")).toBe("other");
  expect(run("")).toBe(0);
  expect(read("rules")).toBe("other");
  // 还没提交，临时文件就被别的程序清掉，也不能动别人写的规则文件。
  expect(run(`rm -rf snapshot\n${setup}\nrm candidate; echo other > rules`)).toBe(0);
  expect(read("rules")).toBe("other");
  // 提交时 mv 失败，规则文件没动过。
  expect(run(`rm -rf snapshot\n${setup}\ntouch snapshot/moving; echo other > rules`)).toBe(0);
  expect(read("rules")).toBe("other");
  expect(existsSync(join(cwd, "candidate"))).toBe(false);
  expect(run(`rm -rf snapshot\n${setup}\ntouch snapshot/moving; mv candidate rules`)).toBe(0);
  if (existed) expect(read("rules")).toBe("old");
  else expect(existsSync(join(cwd, "rules"))).toBe(false);
});
