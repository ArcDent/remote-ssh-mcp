import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { applyEdits, BACKUP_FN, registerFiles, writeScript } from "../src/tools/files.js";
import { runRaw } from "../src/tools/common.js";

vi.mock(import("../src/tools/common.js"), async (original) => ({ ...await original(), runRaw: vi.fn() }));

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

describe("写入前检查", () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-verify-"));
  const local = (script: string, input = "新") => spawnSync("/bin/sh", ["-c", script], {
    encoding: "utf8", input, env: { ...process.env, HOME: dir }, timeout: 2000,
  });
  const registerTool = vi.fn();
  registerFiles({ registerTool } as never, () => true);
  const [, { inputSchema }, call] = registerTool.mock.calls[0];

  it("expect_sha 只接受 64 位小写十六进制值，只能配 content 整份覆盖", () => {
    const sha = inputSchema.expect_sha;
    const expect_sha = "a".repeat(64);
    expect(sha.safeParse(expect_sha).success).toBe(true);
    expect(sha.safeParse(expect_sha.toUpperCase()).success).toBe(false);
    expect(sha.safeParse(expect_sha.slice(1)).success).toBe(false);
    for (const args of [{ mode: "append", content: "" }, { mode: "create", content: "" }, { mode: "overwrite", edits: [{ old: "a", new: "b" }] }]) {
      const r = call({ ...args, expect_sha }, {});
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toBe("expect_sha 只能在整份覆盖时用。");
    }
    expect(runRaw).not.toHaveBeenCalled();
  });

  it("整份覆盖前核对 expect_sha，文件变化后整份覆盖和 edits 都拒绝写入", async () => {
    const path = join(dir, "checked");
    writeFileSync(path, "old");
    const expect_sha = createHash("sha256").update("old").digest("hex");
    const args = { path, mode: "overwrite", backup: false };
    const write: typeof runRaw = async (_, script, opts) => {
      const { status, stdout, stderr } = local(script, opts!.stdin as string);
      return { code: status, stdout, stderr, timedOut: false, timeoutS: 60 };
    };
    vi.mocked(runRaw).mockImplementationOnce(write);
    expect((await call({ ...args, content: "新", expect_sha }, {})).isError).toBe(false);
    expect(readFileSync(path, "utf8")).toBe("新");
    for (const data of [{ content: "改", expect_sha }, { edits: [{ old: "old", new: "改" }] }]) {
      if (data.edits) vi.mocked(runRaw).mockResolvedValueOnce({ code: 0, stdout: Buffer.from("old").toString("base64"), stderr: "", timedOut: false, timeoutS: 60 });
      vi.mocked(runRaw).mockImplementationOnce(write);
      const r = await call({ ...args, ...data }, {});
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain(`${path} 读过以后又被改了，没有写入；请重新读取再改。`);
      expect(readFileSync(path, "utf8")).toBe("新");
    }
  });

  it("传内容期间文件被改过，也拒绝写入", () => {
    const path = join(dir, "racing");
    writeFileSync(path, "old");
    const script = writeScript(path, "overwrite", false, { expectSha: createHash("sha256").update("old").digest("hex") });
    const r = local(`cat() { command cat; printf 别人写的 > '${path}'; }\n${script}`, "新");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("读过以后又被改了");
    expect(readFileSync(path, "utf8")).toBe("别人写的");
  });

  it("解析链接后拒绝目录和非普通文件，不做备份", () => {
    const link = join(dir, "link"), fifo = join(dir, "fifo");
    symlinkSync(dir, link);
    expect(local(`mkfifo '${fifo}'`).status).toBe(0);
    expect(local(writeScript(link, "overwrite", true)).stderr).toContain("是目录，不能当文件写。");
    expect(local(writeScript(fifo, "overwrite", true)).stderr).toContain(`${fifo} 不是普通文件。`);
    expect(existsSync(join(dir, "ops-backups"))).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)("edits 没有读取权限时不报超过 1 MB", async () => {
    const path = join(dir, "private");
    writeFileSync(path, "old", { mode: 0 });
    vi.mocked(runRaw).mockImplementationOnce(async (_, script) => {
      const { status, stdout, stderr } = local(script);
      return { code: status, stdout, stderr, timedOut: false, timeoutS: 60 };
    });
    const r = await call({ path, mode: "overwrite", edits: [{ old: "old", new: "new" }] }, {});
    expect(r.content[0].text).toContain(`没有读取 ${path} 的权限，请带 sudo: true 重试。`);
  });

  it.each(["append", "overwrite"])("%s 按 UTF-8 字节核对上传，少收一个字就不写入", async (mode) => {
    const path = join(dir, mode);
    writeFileSync(path, "old");
    const ok = { code: 0, timedOut: false, stdout: "", stderr: "", timeoutS: 60 };
    if (mode === "overwrite") vi.mocked(runRaw).mockResolvedValueOnce({ ...ok, stdout: Buffer.from("old").toString("base64") });
    vi.mocked(runRaw).mockImplementationOnce(async (_, script, options) => {
      if (mode === "overwrite") expect(options!.timeoutS).toBeGreaterThanOrEqual(610);
      const { status, stderr } = local(script);
      return { ...ok, code: status, stderr };
    });
    const data = mode === "append" ? { content: "新文" } : { edits: [{ old: "old", new: "新文" }], after: "true" };
    const r = await call({ path, mode, ...data }, {});
    expect(r.content[0].text).toContain(`内容没有传完（应有 6 字节，收到 3 字节），${path} 没有改动，请重试。`);
    expect(readFileSync(path, "utf8")).toBe("old");
  });

  it("临时文件属主不一致时不替换、不备份", () => {
    const p = join(dir, "owner");
    writeFileSync(p, "old");
    const r = local(`stat() { case "$3" in *.mcp-write.*) echo 123:456;; *) command stat "$@";; esac; }
${writeScript(p, "overwrite", true)}`);
    expect(r.stderr).toContain(`没有权限保留 ${p} 的属主和属组`);
    expect(readFileSync(p, "utf8")).toBe("old");
    expect(existsSync(join(dir, "ops-backups"))).toBe(false);
  });

  it("带 after 的 create 不覆盖提交时出现的文件，不能建硬链接时仍可新建", () => {
    const p = join(dir, "race");
    const script = writeScript(p, "create", true, { after: "true" });
    expect(local(`ln() { echo other > "$2"; command ln "$@"; }\n${script}`).stderr).toContain(`${p} 已经存在`);
    expect(readFileSync(p, "utf8")).toBe("other\n");
    expect(local(`ln() { return 1; }\n${writeScript(p + "2", "create", true)}`).status).toBe(0);
  });

  it("create 的 after 列出整个目录时只有目标文件", () => {
    const folder = join(dir, "package");
    const r = local(writeScript(join(folder, "target"), "create", true, { after: `ls -A '${folder}'` }));
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("target\n");
    expect(r.stdout).not.toContain(".mcp-write.");
  });

  it("上传中途断线时不替换，也不留下临时文件", () => {
    const p = join(dir, "cut", "a");
    mkdirSync(join(dir, "cut"));
    writeFileSync(p, "old");
    // true 先退出，脚本写报错时管道已经关了，和断线一样。
    spawnSync("/bin/sh", ["-c", '{ sleep 0.2; printf half; } | sh -c "$1" 2>&1 | true', "sh", writeScript(p, "overwrite", false, { bytes: 9 })]);
    expect(readFileSync(p, "utf8")).toBe("old");
    expect(readdirSync(join(dir, "cut"))).toEqual(["a"]);
  });

  it("备份的校验文件名已被占用时换名", () => {
    const r = local(`${BACKUP_FN}\ncd "$HOME"; echo old > a; bk a auto a.sha256; bk a auto a`);
    expect(r.stdout.split("\n")[2]).toMatch(/^backup: .*\/a\.\d{6}-1$/);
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
  const write = (p: string, command: string, backup = false) => spawnSync("/bin/sh", ["-c", writeScript(p, "overwrite", backup, { after: command })], {
    encoding: "utf8", input: "new", env: { ...process.env, HOME: dir },
  });
  it("返回命令输出", () => {
    const p = join(dir, "success");
    expect(write(p, `cat '${p}'`).stdout).toContain("new");
  });
  it.skipIf(!/(GNU|uutils) coreutils/.test(spawnSync("timeout", ["--version"], { encoding: "utf8" }).stdout))(
    "after 到点只恢复一次，命令自己返回 124 则照常重跑", () => {
      const p = join(dir, "timeout");
      writeFileSync(p, "old");
      const after = `echo run >> '${p}.runs'; sleep 1`;
      const r = spawnSync("/bin/sh", ["-c", writeScript(p, "overwrite", false, { after, afterS: 0.1 })], { encoding: "utf8", input: "new" });
      expect(r.status).toBe(124);
      expect(r.stderr).toContain("after 跑了 0.1 秒还没结束");
      expect(readFileSync(p, "utf8")).toBe("old");
      expect(readFileSync(`${p}.runs`, "utf8")).toBe("run\n");
      expect(write(p, "exit 124").stderr).toContain("重跑一次的退出码是 124");
    },
  );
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
