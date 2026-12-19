import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runSsh } from "../src/ssh.js";
import { runRaw } from "../src/tools/common.js";
import { movePort, sshPort } from "../src/tools/ssh-port.js";

vi.mock(import("../src/tools/common.js"), async (original) => ({ ...await original(), runRaw: vi.fn() }));
vi.mock(import("../src/ssh.js"), async (original) => ({ ...await original(), runSsh: vi.fn() }));
vi.mock("node:timers/promises", () => ({ setTimeout: async () => {} }));

it.each([
  ["sshd", "#Port 22\n Port 22\nPort 222\n", "#Port 22\n Port 22\n Port 2222\nPort 222\n", "#Port 22\nPort 222\n"],
  ["nft", "ip saddr 10.0.0.0/8 tcp dport 22 accept # 22\n", "ip saddr 10.0.0.0/8 tcp dport { 22, 2222 } accept # 22\n", ""],
  ["nft", "tcp dport { 22, 80, 100-122 } accept # 22", "tcp dport { 22, 2222, 80, 100-122 } accept # 22", "tcp dport { 80, 100-122 } accept # 22"],
  ["nft", "tcp dport {22} accept", "tcp dport {22, 2222} accept", ""],
  ["nft", "tcp dport 22 accept; # ssh\n", "tcp dport { 22, 2222 } accept; # ssh\n", ""],
  ["fail2ban", "port = 80,22,443 # 22", "port = 80,22,2222,443 # 22", "port = 80,443 # 22"],
] as const)("%s 添加和移除端口：%s", (kind, before, added, removed) => {
  expect(movePort(kind, before, 22, [22, 2222])).toBe(added);
  expect(movePort(kind, before, 22, [])).toBe(removed);
  expect(movePort(kind, before, 23, [])).toBe(before);
  if (kind !== "sshd") expect(movePort(kind, added, 22, [22, 2222])).toBe(added);
});

it("不改范围、注释、来源端口和 UDP", () => {
  const original = "tcp dport 22-80 accept\n# tcp dport 22\ntcp sport 22 udp dport 22 accept\n";
  expect(movePort("nft", original, 22, [22, 44])).toBe(original);
});

it("跳过出站链，下一条无 hook 的链和入站链照常改，多条语句不整行删除", () => {
  const out = "chain out {\n type filter hook output priority 0;\n tcp dport 22 drop\n tcp dport { 22, 80 } drop\n}\n";
  const rest = "chain other {\ntcp dport 22 accept; counter\ntcp dport {22} accept }\nchain in {\n type filter hook input priority 0;\n";
  expect(movePort("nft", out + rest + "tcp dport 22 accept\n", 22, [])).toBe(out + rest);
  expect(movePort("nft", out + "chain other {\ntcp dport 22 accept", 22, [22, 33])).toBe(out + "chain other {\ntcp dport { 22, 33 } accept");
  const add = (port: string) => `${out}add chain inet filter o2 { type filter hook output priority 0; }\nadd rule inet filter o2 tcp dport 22 drop\nadd rule inet filter input tcp dport ${port} accept\ninsert rule inet filter out tcp dport 22 drop`;
  expect(movePort("nft", add("22"), 22, [33])).toBe(add("{ 33 }"));
});

it("fail2ban 删除后仅在列表为空时填入剩余端口", () => {
  expect(movePort("fail2ban", "port = 22 # ssh\nport = 22,80", 22, [], [33, 44])).toBe("port = 33,44 # ssh\nport = 80");
});

const raw = vi.mocked(runRaw);
const ok = { code: 0, stdout: "", stderr: "", timedOut: false, timeoutS: 60 };
const dir = mkdtempSync(join(tmpdir(), "ssh-port-")), config = join(dir, "config");
const original = "Host a\n  HostName localhost\n  Port 22\n";
const add = () => sshPort({ host: "a", port: 2222 }, undefined, config, dir);
const read = (info = "") => raw.mockResolvedValueOnce({ ...ok, stdout: `port 22\nlisten 22\n${info}/etc/ssh/sshd_config ${Buffer.from("Port 22\n").toString("base64")}\n` });
beforeEach(() => { vi.resetAllMocks(); writeFileSync(config, original); });
afterEach(() => {
  for (const [, cmd] of raw.mock.calls) {
    if (cmd === "true") continue;
    const script = cmd.slice(7, -1).replaceAll("'\\''", "'");
    const undo = script.match(/<<MCP_PATH\n([\s\S]*?)\nMCP_PATH\n.*\n([\s\S]*?)\nMCP_UNDO/);
    const inner = [...script.matchAll(/unshare -n sh -c '([^']+)'/g)].map((m) => m[1]);
    for (const s of [script, ...inner, undo?.slice(1).join("\n")]) if (s) expect(spawnSync("sh", ["-n", "-c", s]).status).toBe(0);
  }
});

it.each([{ port: 2222 }, { retire: 2222 }])("定时还原还在等时拒绝 %j", async (args) => {
  read("mcp-undo.timer\nport 2222\nlisten 2222\n");
  const r = await sshPort({ host: "a", ...args }, undefined, config, dir);
  expect(r.content[0]).toMatchObject({ text: "上一次改动还没结束，主机会在 300 秒内自己还原，请过 5 分钟再试。" });
  expect(raw).toHaveBeenCalledTimes(1);
  expect(runSsh).not.toHaveBeenCalled();
});

it("传当前端口不连接也不写配置", async () => {
  const r = await sshPort({ host: "a", port: 22 }, undefined, config, dir);
  expect(r.isError).toBeFalsy();
  expect(r.content[0]).toMatchObject({ text: "a 现在用的就是端口 22，没有改动。" });
  expect(raw).not.toHaveBeenCalled();
  expect(runSsh).not.toHaveBeenCalled();
  expect(readFileSync(config, "utf8")).toBe(original);
});

it("主机应用失败，保留本机配置", async () => {
  read(); raw.mockResolvedValueOnce({ ...ok, code: 41, stderr: "端口占用" });
  expect((await add()).isError).toBe(true);
  expect(readFileSync(config, "utf8")).toBe(original);
  expect(runSsh).not.toHaveBeenCalled();
  const cmd = raw.mock.calls[1][1];
  expect(cmd).toContain("ss -Hltnp");
  expect(cmd).toContain("for attempt in 1 2 3 4 5");
  expect(cmd).toContain("/etc/ssh/sshd_config 刚被别的操作改过，请重试。");
});

it("按别名登录失败，放回本机配置，主机保留两个端口", async () => {
  read(); raw.mockResolvedValueOnce({ ...ok, stdout: "/run/mcp-undo.test" }).mockResolvedValueOnce(ok).mockResolvedValueOnce(ok);
  vi.mocked(runSsh).mockResolvedValueOnce(ok);
  raw.mockImplementationOnce(async () => {
    expect(readFileSync(config, "utf8")).toContain("Port 2222");
    return { ...ok, code: 255, stderr: "Permission denied" };
  });
  const r = await add();
  expect(raw.mock.calls[2][2]?.conn).toEqual({ hostname: "localhost", port: 2222 });
  expect(vi.mocked(runSsh).mock.calls[0][2]?.conn?.args).toContain("StrictHostKeyChecking=accept-new");
  expect(r.content[0]).toMatchObject({ text: expect.stringContaining("新旧端口都开着") });
  expect(readFileSync(config, "utf8")).toBe(original);
});

it.each([0, 255])("等主机时 config 被另一次调用改过，两边的改动都在，最后登录退出码 %i", async (code) => {
  const other = (port: number) => `Host b\n  HostName other\n  Port ${port}\n`;
  writeFileSync(config, original + other(22));
  read(); raw.mockResolvedValueOnce({ ...ok, stdout: "/run/mcp-undo.test" }).mockResolvedValueOnce(ok).mockResolvedValueOnce(ok);
  vi.mocked(runSsh).mockImplementationOnce(async () => { writeFileSync(config, original + other(3333)); return ok; });
  raw.mockImplementationOnce(async () => {
    writeFileSync(config, readFileSync(config, "utf8").replace("3333", "4444"));
    return { ...ok, code, stderr: code ? "Permission denied" : "" };
  });
  expect((await add()).isError ?? false).toBe(code !== 0);
  expect(readFileSync(config, "utf8")).toBe((code ? original : original.replace("22", "2222")) + other(4444));
});

it("还有别名使用旧端口时拒绝关闭", async () => {
  const r = await sshPort({ host: "a", retire: 22 }, undefined, config, dir);
  expect(r.isError).toBe(true);
  expect(r.content[0]).toMatchObject({ text: expect.stringContaining("请先传 port") });
  expect(raw).not.toHaveBeenCalled();
});

it.each([
  ["", "没在运行"], ["fail2ban ", "读不到它守着哪个端口，请检查"],
  ["fail2ban 22,2200:2300", "现在守着 22,2200:2300"], ["fail2ban 2200-2300", "现在守着 2200-2300"],
  ["fail2ban 22", "现在守着 22，没有新端口 2222，请检查 /etc/fail2ban 里 sshd 的 port"],
])("sshd 已监听且防火墙已放行时按读回的 %j 报告，只完成本机切换", async (ban, status) => {
  read(`port 2222\nlisten 2222\n${ban}\nnft\n/etc/nftables.conf ${Buffer.from("tcp dport { 22, 2222 } accept").toString("base64")}\n`);
  vi.mocked(runSsh).mockResolvedValueOnce(ok);
  raw.mockResolvedValueOnce(ok);
  const r = await add();
  expect(r.isError).toBeFalsy();
  expect(r.content[0]).toMatchObject({ text: expect.stringContaining("主机防火墙：已放行 2222") });
  expect(r.content[0]).toMatchObject({ text: expect.stringContaining(`fail2ban：${status}\n`) });
  expect(raw).toHaveBeenCalledTimes(2);
  expect(raw.mock.calls[1][2]?.conn).toEqual({});
  expect(readFileSync(config, "utf8")).toContain("Port 2222");
});

it("主机改过时只报告提交后问到的 fail2ban 端口", async () => {
  read(`fail2ban 22\nnft\n/etc/nftables.conf ${Buffer.from("tcp dport 22 accept; counter").toString("base64")}\n`);
  raw.mockResolvedValueOnce(ok).mockResolvedValueOnce(ok).mockResolvedValueOnce({ ...ok, stdout: "backup\nfail2ban 22,2222\n" }).mockResolvedValueOnce(ok);
  vi.mocked(runSsh).mockResolvedValueOnce(ok);
  expect((await add()).content[0]).toMatchObject({ text: expect.stringContaining("主机防火墙：已放行 2222\nfail2ban：现在守着 22,2222\n") });
  expect(raw.mock.calls[3][1]).toContain('fail2ban-client get sshd action "$a" port');
});

it.each([
  ["22", "主机防火墙已经放行，多半是云防火墙没有放行 TCP 2222，请用户先在云控制台放行再重试。"],
  ["443", "主机防火墙的规则没有改动，请先确认主机防火墙和云防火墙都放行了 TCP 2222 再重试。"],
  ["", "多半是云防火墙没有放行 TCP 2222，请用户先在云控制台放行再重试。"],
] as const)("根据主机防火墙规则 %j 提示登录超时", async (rule, message) => {
  const listening = rule === "22";
  read(rule && `${listening ? "port 2222\nlisten 2222\n" : ""}nft\n/etc/nftables.conf ${Buffer.from(`tcp dport ${rule} accept`).toString("base64")}\n`);
  raw.mockResolvedValueOnce({ ...ok, stdout: "/run/mcp-undo.test" });
  for (let i = 0; i < 3; i++) raw.mockResolvedValueOnce({ ...ok, code: 255, stderr: "Connection timed out" });
  raw.mockResolvedValueOnce(ok);
  const r = await add();
  expect(r.content[0]).toMatchObject({ text: `新端口 2222 从本机连不上（超时）。${message}\n已还原。` });
  if (listening) expect(raw.mock.calls[1][2]?.stdin).toBe(Buffer.from("tcp dport { 22, 2222 } accept").toString("base64") + "\n");
  if (listening) expect(raw.mock.calls[1][1]).toContain('load_table "$d/running"');
});

it("关旧端口时重启 fail2ban，按别名验证失败则还原", async () => {
  writeFileSync(config, original.replace("22", "2222"));
  read(`port 2222\nfail2ban\n/etc/fail2ban/jail.local ${Buffer.from("port = 22,2222").toString("base64")}\n`);
  raw.mockResolvedValueOnce({ ...ok, stdout: "/run/mcp-undo.test" })
    .mockResolvedValueOnce({ ...ok, code: 255, stderr: "Host key verification failed" }).mockResolvedValueOnce(ok);
  const r = await sshPort({ host: "a", retire: 22 }, undefined, config, dir);
  expect(r.content[0]).toMatchObject({ text: "关掉旧端口后，从本机登录不上：Host key verification failed\n已还原。" });
  expect(raw.mock.calls[1][1]).toContain("systemctl restart fail2ban");
  expect(raw.mock.calls[2][2]?.conn).toEqual({});
  expect(raw.mock.calls[3][1]).toContain("systemctl start mcp-undo.service");
});
