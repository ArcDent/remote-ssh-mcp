import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { applyEdits, registerFiles, writeScript } from "../src/tools/files.js";

describe("applyEdits", () => {
  const conf = "listen 443;\nserver_name a;\nlisten 443;\n";

  it("按顺序应用每处修改，后一处作用在前一处的结果上", () => {
    expect(applyEdits(conf, [{ old: "server_name a;", new: "server_name b;" }, { old: "b;", new: "c; # $x `y`" }])).toBe(
      "listen 443;\nserver_name c; # $x `y`\nlisten 443;\n",
    );
  });

  it("all 按字面替换所有匹配，没有匹配仍然拒绝", () => {
    const edits = [{ old: "443", new: "$&", all: true }];
    expect(applyEdits(conf, edits)).toBe("listen $&;\nserver_name a;\nlisten $&;\n");
    expect(() => applyEdits("", edits)).toThrow(/出现 0 次/);
  });

  it("old 不存在或不唯一时拒绝，并指出是哪一处修改", () => {
    expect(() => applyEdits(conf, [{ old: "nope", new: "" }])).toThrow(/edits\[0\]\.old 在文件里出现 0 次/);
    expect(() => applyEdits(conf, [{ old: "a;", new: "b;" }, { old: "listen 443;", new: "x" }])).toThrow(
      /edits\[1\]\.old 出现了 2 次.*，或传 all: true 全部替换/,
    );
  });
});

describe("覆盖写入", () => {
  // 在本机 sh 上跑写入脚本；macOS 的 stat 没有 -c，要走 stat -f 那一支。
  const dir = mkdtempSync(join(tmpdir(), "ssh-mcp-write-"));
  const write = (path: string, content: string) =>
    spawnSync("/bin/sh", ["-c", writeScript(path, "overwrite", false)], {
      input: content,
      encoding: "utf8",
      env: { ...process.env, HOME: dir },
    });

  it.each([0o600, 0o444, 0o4755])("保留原文件的权限 %o", (mode) => {
    const p = join(dir, `f${mode.toString(8)}`);
    writeFileSync(p, "old\n");
    chmodSync(p, mode);
    const r = write(p, "new\n");
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(readFileSync(p, "utf8")).toBe("new\n");
    expect(statSync(p).mode & 0o7777).toBe(mode);
  });
});

describe("create", () => {
  it("只新建文件，重复写入不备份也不覆盖", () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-create-"));
    const p = join(dir, "new");
    const create = (input: string) => spawnSync("/bin/sh", ["-c", writeScript(p, "create", true)], {
      input, encoding: "utf8", env: { ...process.env, HOME: dir },
    });
    expect(create("first").status).toBe(0);
    const r = create("second");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(`${p} 已经存在，没有改动；先读全再整份写，或用 edits 改其中几处。`);
    expect(readFileSync(p, "utf8")).toBe("first");
    expect(existsSync(join(dir, "ops-backups"))).toBe(false);
  });
});

describe("after", () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-after-"));
  const write = (p: string, command: string, backup = false) => spawnSync("/bin/sh", ["-c", writeScript(p, "overwrite", backup, undefined, command)], {
    encoding: "utf8", input: "new", env: { ...process.env, HOME: dir },
  });
  it("返回命令输出", () => {
    const p = join(dir, "success");
    expect(write(p, `cat '${p}'`).stdout).toContain("new");
  });
  it.each([true, false])("失败时放回文件再跑一次，backup=%s", (backup) => {
    const p = join(dir, String(backup));
    writeFileSync(p, "old");
    const r = write(p, `cat '${p}'; grep -q old '${p}' || exit 7`, backup);
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain("new");
    expect(r.stderr).toContain("after 失败（退出码 7），已放回原文件，重跑一次的退出码是 0。");
    expect(readFileSync(p, "utf8")).toBe("old");
  });
  it("原来没有文件就删掉", () => {
    const p = join(dir, "missing");
    expect(write(p, "exit 4").stderr).toContain("重跑一次的退出码是 4");
    expect(existsSync(p)).toBe(false);
  });
  it.each([true, false])("收到 TERM 就恢复原状，不重跑 after，原文件存在=%s", (exists) => {
    const p = join(dir, `term-${exists}`);
    if (exists) writeFileSync(p, "old");
    const r = write(p, `echo run >> '${p}.runs'; kill -TERM "$PPID"`);
    expect(r.status).toBe(124);
    expect(r.stderr).toContain("after 跑了 300 秒还没结束，已停掉并放回原文件。新内容可能已经被服务加载，请检查。");
    expect(readFileSync(`${p}.runs`, "utf8")).toBe("run\n");
    if (exists) expect(readFileSync(p, "utf8")).toBe("old");
    else expect(existsSync(p)).toBe(false);
  });
  it("追加和重启都在连接前拦下", () => {
    const registerTool = vi.fn();
    registerFiles({ registerTool } as never, () => true);
    const call = registerTool.mock.calls[0][2];
    expect(call({ mode: "append", content: "", after: "true" }).content[0].text).toContain("after 不能和 mode append 一起用。");
    expect(call({ mode: "overwrite", content: "", after: "systemctl reboot" }).content[0].text).toContain("拦截");
  });
});
