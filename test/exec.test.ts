import { beforeEach, expect, it, vi } from "vitest";
import { pickSudoPassword, runRaw } from "../src/tools/common.js";
import { registerExec } from "../src/tools/exec.js";

vi.mock("../src/hosts.js", () => ({ assertHost: vi.fn(), listHosts: () => ["web1", "web2"] }));
vi.mock(import("../src/tools/common.js"), async (original) => ({
  ...await original(), runRaw: vi.fn(), pickSudoPassword: vi.fn(),
}));
const registerTool = vi.fn();
registerExec({ registerTool } as never, () => true);
const handle = registerTool.mock.calls[0][2];
const signal = new AbortController().signal;
const call = (args: object) => handle({ host: "web1", ...args }, { signal });
const ok = { code: 0, stdout: "", stderr: "", timeoutS: 60, timedOut: false };
const cmds = { info: "uname", disk: "df" };
beforeEach(() => {
  vi.mocked(runRaw).mockReset().mockResolvedValue(ok);
  vi.mocked(pickSudoPassword).mockImplementation((_, o) => ({ pswd: o.pswd }));
});

it.each(["", " \t", "-i"])("拒绝无效容器名 %j，不在宿主机上执行", async (container) => {
  expect((await call({ cmd: "true", container })).content[0].text).toBe("container 要写容器名或 ID。");
  expect(runRaw).not.toHaveBeenCalled();
});

it("拦截信息带上结果段名", async () => {
  const r = await call({ host: ["web1", "web2"], cmds: { info: "uname", deploy: "reboot" } });
  expect(r.content[0].text).toMatch(/^web1\/deploy：已拦截/);
  expect(runRaw).not.toHaveBeenCalled();
});

it("cmds 只有一条也返回段名，不单独验证密码", async () => {
  const r = await call({ cmds: { info: "uname" }, sudo: true, pswd: "pw" });
  expect(r.content[0].text).toBe("== info exit=0");
  expect(runRaw).toHaveBeenCalledOnce();
});

it("每台主机只验证一次密码，失败只跳过本机各段", async () => {
  vi.mocked(runRaw).mockResolvedValueOnce({ ...ok, code: 1, stderr: "拒绝" });
  const r = await call({ host: ["web1", "web2"], cmds, sudo: true, pswd: "pw" });
  expect(runRaw).toHaveBeenCalledWith("web1", "exit 0", expect.objectContaining({ sudo: true, pswd: "pw", signal, timeoutS: 30, posix: true }));
  expect(vi.mocked(runRaw).mock.calls.map(([h, c]) => `${h} ${c}`)).toEqual(["web1 exit 0", "web2 exit 0", "web2 uname", "web2 df"]);
  expect(r.content[0].text).toMatch(/web1\/info exit=1.*拒绝.*web1\/disk exit=1.*拒绝.*web2\/info exit=0/s);
});

it.each([{ sudo: true }, { conn: { password: "pw" } }])("密码文件或登录密码也要先验证：%j", async (access) => {
  if (access.sudo) vi.mocked(pickSudoPassword).mockReturnValueOnce({ pswd: "stored" });
  vi.mocked(runRaw).mockResolvedValueOnce({ ...ok, code: 255 });
  await call({ cmds, ...access });
  expect(runRaw).toHaveBeenCalledExactlyOnceWith("web1", "exit 0", expect.objectContaining({ ...access, signal, timeoutS: 30 }));
});

it.each(["powershell", "pwsh"])("%s 带登录密码时按原生 shell 验证，再运行两段命令", async (shell) => {
  const conn = { password: "pw" };
  const r = await call({ shell, conn, cmds: { info: "hostname", disk: "Get-PSDrive" } });
  expect(runRaw).toHaveBeenNthCalledWith(1, "web1", "exit 0", expect.objectContaining({ conn, posix: false, signal, timeoutS: 30 }));
  expect(runRaw).toHaveBeenCalledTimes(3);
  expect(r.content[0].text).toBe("== info exit=0\n== disk exit=0");
});
