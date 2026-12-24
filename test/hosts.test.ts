import { mkdirSync, mkdtempSync, writeFileSync, appendFileSync, realpathSync, symlinkSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { aliasesAt, assertHost, endpoint, listHosts, planAliasPort } from "../src/hosts.js";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "ssh-mcp-hosts-"));
  mkdirSync(join(dir, "conf.d"));
  writeFileSync(join(dir, "conf.d", "a.conf"), "Host inc-a\n  HostName 10.0.0.1\n");
  writeFileSync(join(dir, "conf.d", "b.conf"), "Host=inc-b\n");
  writeFileSync(join(dir, "extra"), "Host extra-one\n");
  const config = join(dir, "config");
  writeFileSync(
    config,
    [
      `Include ${join(dir, "conf.d", "*.conf")} ${join(dir, "extra")}`,
      "# Host commented",
      "Host web1",
      "    HostName 10.0.0.3",
      "Host db1 db2",
      "Host *",
      "  ServerAliveInterval 30",
      "Host *.lan web-? !bad",
      `Include ${join(dir, "missing")}`,
    ].join("\n"),
  );
  return { dir, config };
}

describe("listHosts", () => {
  it("Host 和 Include 忽略行尾注释，保留引号内和词中的井号", () => {
    const { dir, config } = fixture();
    writeFileSync(join(dir, "conf #1"), 'Host "inc#1" # 备注\n');
    writeFileSync(config, `Include "${dir}/conf #1" # ${dir}/extra\nHost db#1 "web #2" # staging\nHost=#tag\n`);
    expect(listHosts(config)).toEqual(["inc#1", "db#1", "web #2", "#tag"]);
  });

  it("从 config 及其 Include 里收集写明的别名，跳过通配模式", () => {
    const { config } = fixture();
    expect(listHosts(config).sort()).toEqual(["db1", "db2", "extra-one", "inc-a", "inc-b", "web1"]);
  });

  it("启动后新加的别名不用重启就能看到", () => {
    const { config } = fixture();
    expect(listHosts(config)).not.toContain("new-host");
    appendFileSync(config, "\nHost new-host\n");
    expect(listHosts(config)).toContain("new-host");
  });

  it("config 不存在时返回空列表", () => {
    expect(listHosts(join(tmpdir(), "no-such-ssh-config"))).toEqual([]);
  });
});

describe("assertHost", () => {
  it("接受别名；IP、通配模式和像选项的字符串一律拒绝，并列出别名", () => {
    const { config } = fixture();
    expect(() => assertHost("web1", config)).not.toThrow();
    for (const bad of ["1.2.3.4", "root@10.0.0.10", "*", "-oProxyCommand=x", "web-1"]) {
      expect(() => assertHost(bad, config)).toThrow(/未知主机.*web1/);
    }
  });
});

describe("planAliasPort", () => {
  it("只改同机同端口的两个别名，保留缩进、注释和软链目标", () => {
    const { dir, config } = fixture();
    const target = join(dir, "target");
    symlinkSync(target, join(dir, "link"));
    writeFileSync(target, "Host a\n\tHostName localhost\n\tPort = 22 # keep\n");
    const before = `Include ${dir}/link\r\nHost b\r\n  HostName localhost\r\nHost c\r\n  HostName localhost\r\n  Port 33`;
    writeFileSync(config, before);
    const aliases = aliasesAt(endpoint("a", config), config);
    expect(aliases).toEqual(["a", "b"]);
    const plan = planAliasPort(aliases, 2222, config);
    expect(plan.get(realpathSync(target))).toBe("Host a\n\tHostName localhost\n\tPort = 2222 # keep\n");
    expect(plan.get(realpathSync(config))).toBe(before.replace("Host b", "Host b\r\n  Port 2222"));
    expect(readFileSync(config, "utf8")).toBe(before);
  });

  it("单引号包住的别名也能改", () => {
    const { config } = fixture();
    writeFileSync(config, "Host 'stage'\n Port 22\n");
    expect(planAliasPort(["stage"], 2222, config).get(realpathSync(config))).toBe("Host 'stage'\n Port 2222\n");
  });

  it.each(["ProxyJump", "ProxyCommand"])("同地址同端口也要区分 %s", (option) => {
    const { config } = fixture();
    writeFileSync(config, `Host a b\n ${option} gateway1\nHost c\n ${option} gateway2\nHost *\n HostName 10.0.0.1\n`);
    expect(aliasesAt(endpoint("a", config), config)).toEqual(["a", "b"]);
  });

  it.each(["a b", "a *.lan"])("拒绝共用的 Host %s", (names) => {
    const { config } = fixture();
    writeFileSync(config, `Host ${names}\n`);
    expect(() => planAliasPort(["a"], 2222, config)).toThrow("单独");
  });
});
