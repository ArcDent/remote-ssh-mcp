import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runSsh } from "../src/ssh.js";
import { runRaw, type ToolExtra } from "../src/tools/common.js";
import { movePort, newBanPorts, portRules, sshPort } from "../src/tools/ssh-port.js";

vi.mock(import("../src/tools/common.js"), async (original) => ({ ...await original(), runRaw: vi.fn() }));
vi.mock(import("../src/ssh.js"), async (original) => ({ ...await original(), runSsh: vi.fn() }));
vi.mock("node:timers/promises", () => ({ setTimeout: async () => {} }));
vi.mock(import("node:fs"), async (original) => {
  const fs = await original();
  return { ...fs, writeFileSync: vi.fn(fs.writeFileSync) };
});

it.each([
  ["sshd", "#Port 22\n Port 22\nPort 222\n", "#Port 22\n Port 22\n Port 2222\nPort 222\n", "#Port 22\nPort 222\n"],
  ["nft", "ip saddr 10.0.0.0/8 tcp dport 22 accept # 22\n", "ip saddr 10.0.0.0/8 tcp dport { 22, 2222 } accept # 22\n", ""],
  ["nft", "tcp dport { 22, 80, 100-122 } accept # 22", "tcp dport { 22, 2222, 80, 100-122 } accept # 22", "tcp dport { 80, 100-122 } accept # 22"],
  ["nft", "tcp dport {22} accept", "tcp dport {22, 2222} accept", ""],
  ["nft", "tcp dport 22 accept; # ssh\n", "tcp dport { 22, 2222 } accept; # ssh\n", ""],
  ["nft", "tcp dport ssh accept", "tcp dport { ssh, 2222 } accept", ""],
  ["nft", "tcp dport {80,ssh} accept", "tcp dport {80,ssh,2222} accept", "tcp dport {80} accept"],
  ["nft", "tcp dport {\n 22, 80,\n 443 } accept", "tcp dport {\n 22, 2222, 80,\n 443 } accept", "tcp dport {\n 80,\n 443 } accept"],
  ["nft", "tcp dport 22 drop", "tcp dport { 22, 2222 } drop", "tcp dport 22 drop"],
  ["nft", "tcp dport 22 reject", "tcp dport { 22, 2222 } reject", "tcp dport 22 reject"],
  ["nft", "ip saddr { 10.0.0.1,\n 10.0.0.2 } tcp dport 22 accept\n", "ip saddr { 10.0.0.1,\n 10.0.0.2 } tcp dport { 22, 2222 } accept\n", ""],
  ["nft", "chain in { counter; tcp dport 22 accept; udp dport 53 accept }", "chain in { counter; tcp dport { 22, 2222 } accept; udp dport 53 accept }", "chain in { counter; udp dport 53 accept }"],
  ["nft", 'chain in { tcp dport 22 accept comment "ssh; }" }', 'chain in { tcp dport { 22, 2222 } accept comment "ssh; }" }', "chain in { }"],
  ["nft", "tcp dport {22,\n # ssh, 22\n 80} accept", "tcp dport {22,2222,\n # ssh, 22\n 80} accept", "tcp dport {\n # ssh, 22\n 80} accept"],
] as const)("%s 添加和移除端口：%s", (kind, before, added, removed) => {
  expect(movePort(kind, before, 22, [22, 2222])).toBe(added);
  expect(movePort(kind, before, 22, [])).toBe(removed);
  expect(movePort(kind, before, 23, [])).toBe(before);
  if (kind !== "sshd") expect(movePort(kind, added, 22, [22, 2222])).toBe(added);
});

it("不改范围、变量、命名集合、vmap、注释、字符串、来源端口和 UDP", () => {
  const original = `tcp dport 22-80 accept
tcp dport { 22-80, 90 } accept
tcp dport $ssh accept; tcp dport @ports accept
tcp dport vmap { 22 : accept, 80 : accept }
# tcp dport 22 accept; }
udp dport 53 accept comment "tcp dport 22"
tcp sport 22 udp dport 22 accept comment "\\\"; # } tcp dport 22 accept"
tcp dport 22 counter comment "accept" # drop
tcp dport 22 jump log-accept
tcp dport 22 jump accept.log
tcp dport 22 jump reject-chain
tcp dport 22 jump log.drop
`;
  expect(movePort("nft", original, 22, [22, 44])).toBe(original);
  expect(movePort("nft", original, 22, [])).toBe(original);
});

it("只改 inet filter，其他表的同名链和 add、insert 指令互不影响", () => {
  const other = `table ip filter { chain in { type filter hook output priority 0; tcp dport 22 accept; } }
table inet filter-extra { chain in { tcp dport 22 accept; } }
add rule inet other in tcp dport 22 accept
insert rule ip filter in tcp dport 22 accept\n`;
  const own = (p: string) => `table inet filter { chain in { tcp dport ${p} accept; } }
add rule inet filter in tcp dport ${p} accept
insert rule inet filter in tcp dport ${p} accept\n`;
  expect(movePort("nft", other + own("22"), 22, [22, 33])).toBe(other + own("{ 22, 33 }"));
  expect(movePort("nft", own("22") + other, 22, [])).toBe("table inet filter { chain in { } }\n" + other);
});

it("跳过出站链，下一条无 hook 的链和入站链照常改，多条语句不整行删除", () => {
  const out = "chain out {\n type filter hook output priority 0;\n tcp dport 22 drop\n tcp dport { 22, 80 } drop\n}\n";
  const rest = "chain other {\ntcp dport 22 accept; counter\ntcp dport {22} accept }\nchain in {\n type filter hook input priority 0;\n";
  expect(movePort("nft", out + rest + "tcp dport 22 accept\n", 22, [])).toBe(out + "chain other {\ncounter\n }\nchain in {\n type filter hook input priority 0;\n");
  expect(movePort("nft", out + "chain other {\ntcp dport 22 accept", 22, [22, 33])).toBe(out + "chain other {\ntcp dport { 22, 33 } accept");
  const add = (port: string) => `${out}add chain inet filter o2 { type filter hook output priority 0; }\nadd rule inet filter o2 tcp dport 22 drop\nadd rule inet filter input tcp dport ${port} accept\ninsert rule inet filter out tcp dport 22 drop`;
  expect(movePort("nft", add("22"), 22, [33])).toBe(add("{ 33 }"));
});

it("规整后的表只算入站和无 hook 链里管着这个目标端口的规则", () => {
  const table = `table inet filter {
    set ports {
      type inet_service
      elements = { 20-23, 80 }
    }
    chain in {
      type filter hook input priority 0; policy drop;
      tcp dport 22 accept
      tcp dport { 22, 443 } reject
      tcp dport 20-30 drop
      tcp dport vmap { 22 : accept, 80 : accept }
      udp dport 53 accept comment "tcp dport 22"
    }
    chain out { type filter hook output priority 0; tcp dport 22 accept; }
    chain other { tcp dport @ports accept }
  }`;
  expect(portRules(table, 22)).toEqual(["tcp dport 22 accept", "tcp dport { 22, 443 } reject", "tcp dport 20-30 drop",
    "tcp dport vmap { 22 : accept, 80 : accept }", "tcp dport @ports accept"]);
  expect(portRules(table, 80)).toEqual(["tcp dport vmap { 22 : accept, 80 : accept }", "tcp dport @ports accept"]);
  expect(portRules(table, 2222)).toEqual([]);
});

it("th dport 只跳过明确排除 TCP 的规则", () => {
  const keep = ["meta l4proto { udp, tcp } th dport 22 accept", "th dport 22 drop"];
  const table = ["meta l4proto { udp, sctp } th dport 22 accept", "meta l4proto udp th dport 22 drop", ...keep].join("\n");
  expect(portRules(table, 22)).toEqual(keep);
});

it("命名和匿名 vmap 的新旧端口必须执行同一个动作", () => {
  const named = "tcp dport vmap @ports", inline = "tcp dport vmap { 22 : drop, 80 : accept, 443 : drop }";
  const table = `map ports { type inet_service : verdict; elements = { 22 : accept, 80 : drop, 443 : accept } }\n${named}\n${inline}`;
  expect(portRules(table, 22)).toEqual([named, inline]);
  expect(portRules(table, 22, 80)).toEqual([named, inline]);
  expect(portRules(table, 22, 443)).toEqual([]);
});

it("fail2ban 保留别的服务名和范围，合并 sshd 实际端口，去重并去掉要关的端口", () => {
  expect(newBanPorts("ssh, 22,https,2200:2300", [22, 2222, 3333])).toBe("22,https,2200:2300,3333");
  expect(newBanPorts("ssh,2200-2300", [22, 2222])).toBeUndefined();
  expect(newBanPorts("ssh,80", [2222, 3333], 22)).toBe("80,2222,3333");
  expect(newBanPorts("ssh,2222", [2222], 22)).toBe("2222");
});

const raw = vi.mocked(runRaw);
const ok = { code: 0, stdout: "", stderr: "", timedOut: false, timeoutS: 60 };
const dir = mkdtempSync(join(tmpdir(), "ssh-port-")), config = join(dir, "config");
const original = "Host a\n  HostName localhost\n  Port 22\n";
const add = () => sshPort({ host: "a", port: 2222 }, undefined, config, dir);
const banFile = "/etc/fail2ban/jail.d/zz-mcp-ssh-port.local";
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

it.each(["成功", "失败", "抛错"])("按别名登录失败，旧端口能登录才放回本机配置，旧端口登录%s", async (result) => {
  const available = result === "成功";
  chmodSync(config, 0o640);
  read(); raw.mockResolvedValueOnce({ ...ok, stdout: "/run/mcp-undo.test" }).mockResolvedValueOnce(ok).mockResolvedValueOnce(ok);
  vi.mocked(runSsh).mockResolvedValueOnce(ok);
  raw.mockImplementationOnce(async () => {
    expect(readFileSync(config, "utf8")).toContain("Port 2222");
    return { ...ok, code: 255, stderr: "Permission denied" };
  });
  if (result === "抛错") raw.mockRejectedValueOnce(new Error("找不到主机记录"));
  else raw.mockResolvedValueOnce(available ? ok : { ...ok, code: 255, stderr: "Permission denied" });
  const extra = { signal: new AbortController().signal } as ToolExtra;
  const r = await sshPort({ host: "a", port: 2222 }, extra, config, dir);
  expect(raw.mock.calls[2][2]?.conn).toEqual({ hostname: "localhost", port: 2222 });
  expect(vi.mocked(runSsh).mock.calls[0][2]?.conn?.args).toContain("StrictHostKeyChecking=accept-new");
  expect(raw.mock.calls[5][2]?.conn).toEqual({ port: 22 });
  expect(raw.mock.calls[5][2]?.extra).toBeUndefined();
  expect(r.content[0]).toMatchObject({ text: expect.stringContaining(available ? "新旧端口都开着" : "旧端口 22 已经登录不上，本机 ssh config 留在新端口 2222，请检查后重试。") });
  expect(readFileSync(config, "utf8")).toBe(available ? original : original.replace("22", "2222"));
  expect(statSync(config).mode & 0o777).toBe(0o640);
});

it("写临时文件中途磁盘满，原配置不变，临时文件删掉", async () => {
  read("port 2222\nlisten 2222\n");
  vi.mocked(runSsh).mockResolvedValueOnce(ok);
  vi.mocked(writeFileSync).mockImplementationOnce((path) => {
    writeFileSync(path, "只写了一半");
    throw new Error("磁盘已满");
  });
  const r = await add();
  expect(r.content[0]).toMatchObject({ text: expect.stringContaining("磁盘已满") });
  expect(readFileSync(config, "utf8")).toBe(original);
  expect(readdirSync(dir).filter((name) => name.startsWith("config."))).toEqual([]);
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
  if (code) raw.mockResolvedValueOnce(ok);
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
  ["", "没在运行，没有改它的配置"], ["fail2ban ", "读不到它守着哪个端口，请检查"],
  ["fail2ban 22,2200:2300", "现在守着 22,2200:2300"], ["fail2ban ssh,2200-2300", "现在守着 ssh,2200-2300"],
])("sshd 已监听且防火墙已放行时按读回的 %j 报告，只完成本机切换", async (ban, status) => {
  read(`port 2222\nlisten 2222\n${ban}\nnft\n/etc/nftables.conf ${Buffer.from("tcp dport { 22, 2222 } accept").toString("base64")}\n`);
  vi.mocked(runSsh).mockResolvedValueOnce(ok);
  raw.mockResolvedValueOnce({ ...ok, stdout: "tcp dport { 22, 2222 } accept" }).mockResolvedValueOnce(ok);
  const r = await add();
  expect(r.isError).toBeFalsy();
  expect(r.content[0]).toMatchObject({ text: expect.stringContaining("主机防火墙：规则里已经有 2222") });
  expect(r.content[0]).toMatchObject({ text: expect.stringContaining(`fail2ban：${status}\n`) });
  expect(raw).toHaveBeenCalledTimes(3);
  expect(raw.mock.calls[1][1]).toContain("nft -s list table inet filter");
  // 开机规则文件也核对，加载不了时不拦。
  expect(raw.mock.calls[1][1]).toContain("table_of - 2>/dev/null || :");
  expect(raw.mock.calls[1][2]?.stdin).toBe("tcp dport { 22, 2222 } accept");
  expect(raw.mock.calls[2][2]?.conn).toEqual({});
  expect(readFileSync(config, "utf8")).toContain("Port 2222");
});

it.each(["22,2222", "22"])("只写自己的 fail2ban 文件，按提交后读到的 %s 报告", async (ports) => {
  read(`fail2ban ssh\nnft\n/etc/nftables.conf ${Buffer.from("tcp dport 22 drop; tcp dport 22 accept").toString("base64")}\n`);
  raw.mockResolvedValueOnce({ ...ok, stdout: "tcp dport { 22, 2222 } drop\ntcp dport { 22, 2222 } accept" })
    .mockResolvedValueOnce(ok).mockResolvedValueOnce(ok).mockResolvedValueOnce({ ...ok, stdout: `backup\nfail2ban ${ports}\n` }).mockResolvedValueOnce(ok);
  vi.mocked(runSsh).mockResolvedValueOnce(ok);
  const status = ports === "22" ? "22，没有新端口 2222，请检查 /etc/fail2ban 里 sshd 的 port" : ports;
  expect((await add()).content[0]).toMatchObject({ text: expect.stringContaining(`主机防火墙：已在 2 条规则里加上 2222\nfail2ban：现在守着 ${status}（写在 ${banFile}）\n`) });
  expect(raw.mock.calls[0][1]).not.toMatch(/\/etc\/fail2ban\/jail(?:\.local|\.d\/\*)/);
  expect(raw.mock.calls[2][1]).toContain(banFile);
  const input = String(raw.mock.calls[2][2]?.stdin).trim().split("\n");
  expect(Buffer.from(input.at(-1)!, "base64").toString()).toBe("# 由 remote-ssh-mcp 的 ssh_port 写入，会盖过 jail.local 里 sshd 的 port。想自己管就删掉这个文件。\n[sshd]\nport = 22,2222\n");
  expect(raw.mock.calls[4][1]).toContain('fail2ban-client get sshd action "$a" port');
});

it.each([
  ["22", "主机防火墙规则已加上新端口，多半是云防火墙没有放行 TCP 2222，请用户先在云控制台放行再重试。"],
  ["443", "主机防火墙的规则没有改动，请先确认主机防火墙和云防火墙都放行了 TCP 2222 再重试。"],
  ["", "多半是云防火墙没有放行 TCP 2222，请用户先在云控制台放行再重试。"],
] as const)("根据主机防火墙规则 %j 提示登录超时", async (rule, message) => {
  const listening = rule === "22";
  read(rule && `${listening ? "port 2222\nlisten 2222\n" : ""}nft\n/etc/nftables.conf ${Buffer.from(`tcp dport ${rule} accept`).toString("base64")}\n`);
  if (rule) raw.mockResolvedValueOnce({ ...ok, stdout: `tcp dport ${listening ? "{ 22, 2222 }" : rule} accept` });
  raw.mockResolvedValueOnce({ ...ok, stdout: "/run/mcp-undo.test" });
  for (let i = 0; i < 3; i++) raw.mockResolvedValueOnce({ ...ok, code: 255, stderr: "Connection timed out" });
  raw.mockResolvedValueOnce(ok);
  const r = await add();
  expect(r.content[0]).toMatchObject({ text: `新端口 2222 从本机连不上（超时）。${message}\n已还原。` });
  if (listening) expect(raw.mock.calls[2][2]?.stdin).toBe(Buffer.from("tcp dport { 22, 2222 } accept").toString("base64") + "\n");
  if (listening) expect(raw.mock.calls[2][1]).toContain('load_table "$d/running"');
});

it("关旧端口时重启 fail2ban，按别名验证失败则还原", async () => {
  writeFileSync(config, original.replace("22", "2222"));
  read(`port 2222\nfail2ban 22,2222\n${banFile} ${Buffer.from("[sshd]\nport = 22,2222").toString("base64")}\n`);
  raw.mockResolvedValueOnce({ ...ok, stdout: "/run/mcp-undo.test" })
    .mockResolvedValueOnce({ ...ok, code: 255, stderr: "Host key verification failed" }).mockResolvedValueOnce(ok);
  const r = await sshPort({ host: "a", retire: 22 }, undefined, config, dir);
  expect(r.content[0]).toMatchObject({ text: "关掉旧端口后，从本机登录不上：Host key verification failed\n已还原。" });
  expect(raw.mock.calls[1][1]).toContain("systemctl restart fail2ban");
  expect(raw.mock.calls[2][2]?.conn).toEqual({});
  expect(raw.mock.calls[3][1]).toContain("systemctl start mcp-undo.service");
});

it("隔离加载候选后逐条核对，不能把其他规则里有新端口当成来源限制已生效", async () => {
  const rule = "ip saddr 10.0.0.1 tcp dport $ports drop\ntcp dport 22 accept";
  read(`nft\n/etc/nftables.conf ${Buffer.from(rule).toString("base64")}\n`);
  raw.mockResolvedValueOnce({ ...ok, stdout: "ip saddr 10.0.0.1 tcp dport 20-30 drop\ntcp dport { 22, 2222 } accept" });
  const r = await add();
  expect(r.isError).toBe(true);
  expect(r.content[0]).toMatchObject({ text: "这些防火墙规则管着旧端口 22，工具没法自动加上 2222，请先用 firewall 手工加好再重试：\nip saddr 10.0.0.1 tcp dport 20-30 drop\n主机没有改动。" });
  expect(raw).toHaveBeenCalledTimes(2);
  expect(raw.mock.calls[1][1]).toContain("unshare -n");
  expect(raw.mock.calls[1][2]?.stdin).toBe(rule.replace("22", "{ 22, 2222 }"));
  expect(readFileSync(config, "utf8")).toBe(original);
});

it("关端口后列出仍匹配的规则，fail2ban 读回 ssh 时只提醒漏掉的 3333", async () => {
  const rule = "tcp dport 2222 drop\ntcp dport 2222 accept\ntcp dport 2200-2300 accept";
  read(`port 2222\nport 3333\nfail2ban ssh,2222,3333\nnft\n/etc/nftables.conf ${Buffer.from(rule).toString("base64")}\n/etc/ssh/sshd_config.d/ports.conf ${Buffer.from("Port 2222\nPort 3333\n").toString("base64")}\n`);
  const left = "tcp dport 2222 drop\ntcp dport 2200-2300 accept";
  raw.mockResolvedValueOnce({ ...ok, stdout: left }).mockResolvedValueOnce(ok).mockResolvedValueOnce(ok)
    .mockResolvedValueOnce({ ...ok, stdout: "backup\nfail2ban ssh\n" });
  const r = await sshPort({ host: "a", retire: 2222 }, undefined, config, dir);
  expect(r.isError).toBeFalsy();
  expect(raw.mock.calls[1][2]?.stdin).toBe(left);
  expect(r.content[0]).toMatchObject({ text: expect.stringContaining(`主机防火墙：已从 1 条放行规则里去掉 2222；这些规则还管着 2222，没有动：\n${left}\nfail2ban：现在守着 ssh，没有端口 3333，请检查 /etc/fail2ban 里 sshd 的 port（写在 ${banFile}）`) });
});

it.each([true, false])("没有运行表也核对并写回开机规则，添加端口：%s", async (adding) => {
  const rules = (ports: string) => `table inet filter { chain in { tcp dport ${ports} accept; } }`;
  const before = rules(adding ? "22" : "{ 22, 2222 }"), after = rules(adding ? "{ 22, 2222 }" : "{ 2222 }");
  if (!adding) writeFileSync(config, original.replace("22", "2222"));
  read(`${adding ? "" : "port 2222\n"}/etc/nftables.conf ${Buffer.from(before).toString("base64")}\n`);
  raw.mockResolvedValueOnce({ ...ok, stdout: adding ? after : rules("2222") })
    .mockResolvedValueOnce(ok).mockResolvedValueOnce(ok).mockResolvedValueOnce(ok);
  if (adding) { vi.mocked(runSsh).mockResolvedValueOnce(ok); raw.mockResolvedValueOnce(ok); }
  const r = adding ? await add() : await sshPort({ host: "a", retire: 22 }, undefined, config, dir);
  expect(r.isError).toBeFalsy();
  expect(r.content[0]).toMatchObject({ text: expect.stringContaining(adding ? "主机防火墙：已在 1 条规则里加上 2222" : "主机防火墙：已从 1 条放行规则里去掉 22") });
  expect(raw.mock.calls[1][1]).toContain("unshare -n");
  expect(raw.mock.calls[1][2]?.stdin).toBe(after);
  expect(String(raw.mock.calls[2][2]?.stdin).split("\n")).toContain(Buffer.from(after).toString("base64"));
  expect(raw.mock.calls[2][1]).toContain('if [ -e "$d/live" ]; then load_table "$d/candidate"');
});

it("没有运行表且文件没改时核对文件里的表，拒绝动作不同的 vmap", async () => {
  const table = "table inet filter { map ports { elements = { 22 : drop, 2222 : accept } } chain in { tcp dport vmap @ports } }";
  read(`/etc/nftables.conf ${Buffer.from(table).toString("base64")}\n`);
  raw.mockResolvedValueOnce({ ...ok, stdout: table });
  const r = await add();
  expect(r.isError).toBe(true);
  expect(r.content[0]).toMatchObject({ text: expect.stringContaining("tcp dport vmap @ports\n主机没有改动。") });
  expect(raw).toHaveBeenCalledTimes(2);
  expect(raw.mock.calls[1][2]?.stdin).toBe(table);
});

it("运行中的规则临时放行了新端口，开机规则却没有，也要拒绝", async () => {
  const table = "table inet filter { set ports { elements = { 22 } } chain in { tcp dport @ports accept } }";
  read(`nft\n/etc/nftables.conf ${Buffer.from(table).toString("base64")}\n`);
  raw.mockResolvedValueOnce({ ...ok, stdout: `${table}\n# 运行中的表\n${table.replace("22", "22, 2222")}\n` });
  const r = await add();
  expect(r.isError).toBe(true);
  expect(r.content[0]).toMatchObject({ text: expect.stringContaining("工具没法自动加上 2222，请先用 firewall 手工加好再重试：\ntcp dport @ports accept\n") });
  expect(raw.mock.calls[1][1]).toContain("table_of - 2>/dev/null || :");
  expect(raw).toHaveBeenCalledTimes(2);
});

it.each([
  ["policy drop;", "tcp dport 22 accept;", true],
  ["policy drop;", "tcp dport { 22, 2222 } accept;", false],
  ["policy accept;", "tcp dport 22 accept;", false],
])("防火墙没在运行时关旧端口，开机规则 %s %s，拒绝：%s", async (policy, rule, refused) => {
  const table = (r: string) => `table inet filter {\n\tchain in {\n\t\ttype filter hook input priority filter; ${policy}\n\t\t${r}\n\t}\n}\n`;
  writeFileSync(config, original.replace("22", "2222"));
  read(`port 2222\n/etc/nftables.conf ${Buffer.from(table(rule)).toString("base64")}\n`);
  raw.mockResolvedValueOnce({ ...ok, stdout: `${table(rule.includes("{") ? "tcp dport 2222 accept;" : "")}# 运行中的表\n` });
  for (let i = 0; i < 3; i++) raw.mockResolvedValueOnce(ok);
  const r = await sshPort({ host: "a", retire: 22 }, undefined, config, dir);
  expect(!!r.isError).toBe(refused);
  if (refused) expect(r.content[0]).toMatchObject({ text: "/etc/nftables.conf 里没有单独放行 2222 的规则，关掉 22 后主机一重启就可能登录不上。请先用 firewall 加上放行规则再重试。\n主机没有改动。" });
});

it("运行中和文件里都没有 inet filter 时跳过核对", async () => {
  const file = "# table inet filter\ntable ip filter { chain in { tcp dport 22 accept; } }";
  read(`port 2222\nlisten 2222\n/etc/nftables.conf ${Buffer.from(file).toString("base64")}\n`);
  vi.mocked(runSsh).mockResolvedValueOnce(ok);
  raw.mockResolvedValueOnce(ok);
  expect((await add()).content[0]).toMatchObject({ text: expect.stringContaining("主机防火墙：没有启用") });
  expect(raw).toHaveBeenCalledTimes(2);
  expect(raw.mock.calls[1][1]).toBe("true");
});

it.each(["主机配置", "运行表", "候选表"])("%s 被截断时不改主机和本机", async (source) => {
  if (source !== "主机配置") read("nft\n" + (source === "候选表" ? `/etc/nftables.conf ${Buffer.from("tcp dport 22 accept").toString("base64")}\n` : ""));
  raw.mockResolvedValueOnce({ ...ok, stdout: "port 22\n", omitted: { stdout: 1 } });
  const r = await add();
  expect(r.isError).toBe(true);
  expect(r.content[0]).toMatchObject({ text: "主机配置超过 8 MB，没有读全。主机没有改动。" });
  expect(raw).toHaveBeenCalledTimes(source === "主机配置" ? 1 : 2);
  expect(runSsh).not.toHaveBeenCalled();
  expect(readFileSync(config, "utf8")).toBe(original);
});
