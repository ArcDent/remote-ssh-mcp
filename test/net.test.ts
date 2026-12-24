import { execFile, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { xuiBase, xuiRequest } from "../src/tools/net.js";

const hasSqlite = spawnSync("sqlite3", ["-version"]).status === 0;

describe.skipIf(!hasSqlite)("xuiBase 找面板库", () => {
  // 在本机 sh 上跑，库和令牌都放临时目录；脚本最后打印算出的面板地址。
  const dir = mkdtempSync(join(tmpdir(), "ssh-mcp-xui-"));
  const token = join(dir, "token");
  writeFileSync(token, "test-xui-token\n");
  const first = join(dir, "a.db");
  const second = join(dir, "b.db");

  const makeDb = (path: string, settings: Record<string, string>) => {
    const rows = Object.entries(settings).map(([k, v]) => `insert into settings values ('${k}', '${v}');`);
    const r = spawnSync("sqlite3", [path, `create table settings (key text, value text); ${rows.join(" ")}`]);
    expect(r.status).toBe(0);
  };
  const base = (dbs: string[]) =>
    spawnSync("/bin/sh", ["-c", `${xuiBase(dbs, token)}\necho "U=$U"`], { encoding: "utf8" });

  it("库只在第二个路径时用它", () => {
    makeDb(second, { webListen: "", webPort: "40123", webBasePath: "/abc/" });
    const r = base([join(dir, "none.db"), second]);
    expect(r.stderr).toBe("");
    expect(r.stdout).toBe("U=http://127.0.0.1:40123/abc\n");
  });

  it("两个路径都有库时用第一个", () => {
    makeDb(first, { webPort: "1111", webBasePath: "x" });
    const r = base([first, second]);
    expect(r.stdout).toBe("U=http://127.0.0.1:1111/x\n");
  });

  it("库里没有 webPort 时用面板默认端口 2053", () => {
    const db = join(dir, "noport.db");
    makeDb(db, { webBasePath: "/p/" });
    expect(base([db]).stdout).toBe("U=http://127.0.0.1:2053/p\n");
  });

  it("两处都没有库时报错，列出试过的路径", () => {
    const missing = [join(dir, "x.db"), join(dir, "y.db")];
    const r = base(missing);
    expect(r.status).not.toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("x-ui.db not found");
    for (const p of missing) expect(r.stderr).toContain(p);
  });

  it("库读不出来时报错，不拿默认地址去试", () => {
    const bad = join(dir, "bad.db");
    writeFileSync(bad, "not a database, just some text that is long enough to have a header");
    const r = base([bad]);
    expect(r.status).not.toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).not.toBe("");
  });

  it.each([
    { status: 200, length: 10, code: 18, error: "curl 退出码 18，响应可能不完整" },
    { status: 403, length: 4, code: 22, error: "http=403" },
  ])("xui_api 令牌不进 curl 参数，收到 $status 和 4 字节正文时报告 $error", async ({ status, length, code, error }) => {
    let auth: string | undefined, mode: number | undefined;
    let args: string[] = [];
    const server = createServer((req, res) => {
      auth = req.headers.authorization;
      args = readFileSync(join(dir, "args"), "utf8").trimEnd().split("\n");
      mode = statSync(args[args.indexOf("-K") + 1], { throwIfNoEntry: false })?.mode;
      res.writeHead(status, { "Content-Length": length, Connection: "close" }).end("part");
    });
    await once(server.listen(0, "127.0.0.1"), "listening");
    try {
      const db = join(dir, `${status}.db`);
      makeDb(db, { webPort: String((server.address() as AddressInfo).port) });
      // 只记录传给 curl 的参数，请求仍由本机 curl 发出。
      const script = `curl() { printf '%s\\n' "$@" > args; command curl "$@"; }\n` + xuiBase([db], token) + xuiRequest("GET", "test");
      await expect(promisify(execFile)("/bin/sh", ["-c", script], { cwd: dir })).rejects.toMatchObject({
        code, stdout: "part", stderr: expect.stringContaining(error),
      });
      expect(auth).toBe("Bearer test-xui-token");
      expect(args.join(" ")).not.toContain("test-xui-token");
      expect(mode! & 0o777).toBe(0o600);
      for (const opt of ["-K", "-o"]) expect(existsSync(args[args.indexOf(opt) + 1])).toBe(false);
    } finally {
      server.close();
    }
  });
});
