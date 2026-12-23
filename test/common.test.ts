import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { probeHost, runSsh, SUDO_BAD_PW, SUDO_NEED_PW, SUDO_SOME_NOPASSWD } from "../src/ssh.js";
import { handleSudoMarkers, pickSudoPassword, progressReporter, runRaw, storedSudoPassword, type ToolExtra } from "../src/tools/common.js";

vi.mock("../src/hosts.js", () => ({ assertHost: vi.fn() }));
vi.mock(import("../src/ssh.js"), async (original) => ({ ...await original(), probeHost: vi.fn(), runSsh: vi.fn() }));

it("等待时间可以超过单段时限，进度不设总数", () => {
  const sendNotification = vi.fn().mockResolvedValue(undefined);
  const tick = progressReporter({ _meta: { progressToken: 1 }, sendNotification } as unknown as ToolExtra, 5);
  tick!(10);
  expect(sendNotification.mock.calls[0][0].params).toEqual({ progressToken: 1, progress: 10, message: "已等待 10s，每段上限 5s" });
});

it.each([124, 137])("一秒时限内立即返回 %i 不算主机超时", async (code) => {
  vi.mocked(probeHost).mockResolvedValueOnce({ os: "Linux", timeout: true, msys: false });
  vi.mocked(runSsh).mockResolvedValueOnce({ code, durationMs: 100, timedOut: false, timeoutS: 1, stdout: "", stderr: "" });
  expect((await runRaw("box", "true", { timeoutS: 1 })).remoteTimedOut).toBeUndefined();
});

describe("按主机取 sudo 密码", () => {
  const host = "test-box";
  let dir: string, file: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ssh-mcp-sudo-file-"));
    file = join(dir, host);
    vi.stubEnv("SSH_MCP_SUDO_PW_DIR", dir);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([0o600, 0o400])("只去掉一个行末换行，保留两端空格（mode=%i）", (mode) => {
    writeFileSync(file, " pw \n");
    chmodSync(file, mode);
    expect(storedSudoPassword(host, dir)).toEqual({ password: " pw ", file, mtimeMs: statSync(file).mtimeMs });
  });

  it("拒绝其他用户能读的文件", () => {
    writeFileSync(file, "pw");
    chmodSync(file, 0o644);
    expect(() => storedSudoPassword(host)).toThrow(`sudo 密码文件 ${file} 的权限是 644，别人也能读；请先 chmod 600。`);
  });

  it.each(["", "\n", "a\nb", "pw\r\n", "pw\n\n"])("拒绝空密码或多余的换行：%j", (s) => {
    writeFileSync(file, s, { mode: 0o600 });
    expect(() => storedSudoPassword(host)).toThrow(`sudo 密码文件 ${file} 要只有一行密码，末尾最多一个换行。`);
  });

  it("不按路径读密码，也不读隐藏文件", () => {
    for (const h of [".hidden", "x\\y", "x"]) writeFileSync(join(dir, h), "pw", { mode: 0o600 });
    expect(storedSudoPassword(".hidden")).toBeUndefined();
    expect(storedSudoPassword("x\\y")).toBeUndefined();
    expect(storedSudoPassword("../x", join(dir, "subdir"))).toBeUndefined();
  });

  it("没有文件或没配目录时不取密码", () => {
    expect(storedSudoPassword(host)).toBeUndefined();
    vi.stubEnv("SSH_MCP_SUDO_PW_DIR", undefined);
    expect(storedSudoPassword(host)).toBeUndefined();
  });

  it("别名对应目录时不当作密码文件读", () => {
    mkdirSync(file);
    expect(storedSudoPassword(host)).toBeUndefined();
  });

  it("只在默认登录用户和端口用 POSIX sudo 时读文件，显式密码优先", () => {
    writeFileSync(file, "stored", { mode: 0o600 });
    expect(pickSudoPassword(host, { sudo: true }, dir)).toEqual({ pswd: "stored", stored: { file, mtimeMs: statSync(file).mtimeMs } });
    expect(pickSudoPassword(host, { sudo: true, pswd: "explicit" }, dir)).toEqual({ pswd: "explicit" });
    expect(pickSudoPassword(host, { sudo: true, conn: { user: "other" } }, dir)).toEqual({});
    expect(pickSudoPassword(host, { sudo: true, conn: { port: 22 } }, dir)).toEqual({});
    expect(pickSudoPassword(host, { sudo: true, posix: false }, dir)).toEqual({});
    expect(pickSudoPassword(host, {}, dir)).toEqual({});
  });

  it("缺密码时给出两种重试方法，显式密码被拒只删标记行", () => {
    const need = `这台主机的 sudo 要密码，服务里也没存。不要转给用户手动执行：请用户把登录用户的密码存进 SSH_MCP_SUDO_PW_DIR 目录下名为「${host}」的文件（权限 600）后重试；用户不想存时，向用户要到密码后带 pswd 重试。`;
    vi.stubEnv("SSH_MCP_SUDO_PW_DIR", undefined);
    expect(handleSudoMarkers(`before\r\n${SUDO_NEED_PW}\r\n`, host, { sentPassword: false })).toBe(`before\r\n${need}\r\n`);
    expect(handleSudoMarkers(`before\n${SUDO_BAD_PW}\n`, host, { sentPassword: true })).toBe("before\n");
    const other = `not ${SUDO_NEED_PW}\n${SUDO_BAD_PW} suffix`;
    expect(handleSudoMarkers(other, host, { sentPassword: true })).toBe(other);
  });

  it("部分免密时在原指引前说明如何单独运行这些命令", () => {
    const translate = (marker: string) => handleSudoMarkers(marker, host, { sentPassword: false });
    expect(translate(SUDO_SOME_NOPASSWD)).toBe("这个账号只有个别命令免密，用 sudo -n -l 能看到是哪些。只跑这些命令时不要带 sudo: true，直接在命令里写 sudo -n <命令>。" + translate(SUDO_NEED_PW));
  });

  it.each([
    [`before\n${SUDO_BAD_PW}\nafter`, true], [`${SUDO_NEED_PW}\n\n`, false],
    [SUDO_BAD_PW, false], [SUDO_NEED_PW, true],
  ] as const)("不是末行或与送密方式不符时不改 stderr：%j", (stderr, sentPassword) => {
    expect(handleSudoMarkers(stderr, host, { sentPassword })).toBe(stderr);
  });

  it.each([[host, { port: 222 }], [host, { user: "other" }], [".hidden", {}], ["a/b", {}], ["a\\b", {}]] as const)(
    "本次不能使用密码文件时只提示传 pswd：%s %j", (h, conn) => {
      expect(handleSudoMarkers(SUDO_NEED_PW, h, { sentPassword: false, conn })).toBe(
        "这台主机的 sudo 要密码，这次调用用不了服务里存的密码文件（带了 conn.user 或 conn.port，或者别名不能当文件名）。不要转给用户手动执行：向用户要到密码后带 pswd 重试。",
      );
    },
  );

  it.each([[true, 2], [false, 1]] as const)("runRaw 不翻译非 sudo 或退出码不是 1 的标记", async (sudo, code) => {
    vi.mocked(probeHost).mockResolvedValueOnce({ os: "Linux", msys: false, timeout: false });
    vi.mocked(runSsh).mockResolvedValueOnce({ code, timedOut: false, timeoutS: 60, stdout: "", stderr: SUDO_NEED_PW });
    expect((await runRaw(host, "true", { sudo })).stderr).toBe(SUDO_NEED_PW);
  });

  it("存的密码被拒后停用文件，后续缺密码仍提示更新，直到修改时间变了", () => {
    writeFileSync(file, "wrong", { mode: 0o600 });
    const bad = `服务里存的 sudo 密码不对，已停用 SSH_MCP_SUDO_PW_DIR 下的「${host}」文件，文件改过之后才会再用。不要再试，也不要转给用户手动执行：请用户更新这个文件后再调用。`;
    const { stored } = pickSudoPassword(host, { sudo: true });
    expect(handleSudoMarkers(`${SUDO_BAD_PW}\n`, host, { sentPassword: true, stored })).toBe(`${bad}\n`);
    expect(storedSudoPassword(host)).toBeUndefined();
    expect(handleSudoMarkers(SUDO_NEED_PW, host, { sentPassword: false })).toBe(bad);
    writeFileSync(file, "fixed");
    utimesSync(file, 100, 100);
    expect(storedSudoPassword(host)).toEqual({ password: "fixed", file, mtimeMs: 100_000 });
  });

  it("送密后更新文件，迟到的拒绝标记不会停用新版", () => {
    writeFileSync(file, "old", { mode: 0o600 });
    const { stored } = pickSudoPassword(host, { sudo: true });
    writeFileSync(file, "new");
    utimesSync(file, 123, 123);
    handleSudoMarkers(SUDO_BAD_PW, host, { sentPassword: true, stored });
    expect(storedSudoPassword(host)).toEqual({ password: "new", file, mtimeMs: 123_000 });
  });

  it("新版已被停用时，旧版迟到的拒绝标记不会把它重新启用", () => {
    writeFileSync(file, "old", { mode: 0o600 });
    utimesSync(file, 100, 100);
    const a = pickSudoPassword(host, { sudo: true }).stored;
    utimesSync(file, 200, 200);
    const b = pickSudoPassword(host, { sudo: true }).stored;
    handleSudoMarkers(SUDO_BAD_PW, host, { sentPassword: true, stored: b });
    handleSudoMarkers(SUDO_BAD_PW, host, { sentPassword: true, stored: a });
    expect(storedSudoPassword(host)).toBeUndefined();
  });
});

it.each([false, true])("runRaw 的探测透传取消信号，显式 signal 优先（%s）", async (explicit) => {
  vi.mocked(probeHost).mockClear();
  vi.mocked(runSsh).mockClear();
  const extra = { signal: new AbortController().signal } as ToolExtra;
  const signal = explicit ? new AbortController().signal : undefined;
  const failure = { code: null, stdout: "", stderr: "", timedOut: false, timeoutS: 15, cancelled: true };
  vi.mocked(probeHost).mockResolvedValueOnce({ os: "", timeout: false, msys: false, failure });
  expect(await runRaw("cancel-test", "true", { extra, signal, conn: { port: 2222 } })).toBe(failure);
  expect(probeHost).toHaveBeenCalledWith("cancel-test", { args: ["-p", "2222"], password: undefined }, signal ?? extra.signal);
  expect(runSsh).not.toHaveBeenCalled();
});
