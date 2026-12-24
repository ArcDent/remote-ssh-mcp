import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { runRaw, type ToolExtra } from "../src/tools/common.js";
import { canLogin, checkFile, guardedChange } from "../src/tools/guarded.js";

vi.mock(import("../src/tools/common.js"), async (original) => ({ ...await original(), runRaw: vi.fn() }));
const raw = vi.mocked(runRaw);
const reply = (code = 0, stdout = "", stderr = "") => raw.mockResolvedValueOnce({ code, stdout, stderr, timeoutS: 60, timedOut: false });
const verify = vi.fn(async (): Promise<string | null> => null);
const change = () => guardedChange("a", { prepare: "prepare", apply: "apply", undo: "undo", commit: "commit", verify }, { sudo: true, extra: {} as ToolExtra });
const script = (cmd: string) => cmd.slice(7, -1).replaceAll("'\\''", "'");
const retry = "还原没有做完：服务失败。主机会在 300 秒内再还原一次，请过 5 分钟再检查主机。";
const noRetry = "还原没有做完，主机也不会再自动还原，请马上检查主机：";
beforeEach(() => vi.resetAllMocks());

it("写前核对读到的文件内容，过期时拒绝", () => {
  const file = "test/guarded.test.ts", before = readFileSync(file, "utf8");
  const check = (s?: string) => spawnSync("sh", ["-c", checkFile(file, s)], { encoding: "utf8" });
  expect(check(before).status).toBe(0);
  expect(check(before + "x")).toMatchObject({ status: 1, stderr: expect.stringContaining(`${file} 刚被别的操作改过，请重试。`) });
  expect(check()).toMatchObject({ status: 1 });
  expect(spawnSync("sh", ["-c", checkFile("test/no-such-file")]).status).toBe(0);
});

it.each([[1, "主机没有改动。"], [41, "已还原。"], [43, retry], [45, noRetry]] as const)("准备或应用失败，返回退出码 %i 对应的状态", async (code, state) => {
  reply(code, "服务失败", "出错");
  const result = await change();
  expect(result).toEqual({ error: expect.stringContaining(state) });
  expect(result).toEqual({ error: expect.stringContaining("出错") });
  expect(verify).not.toHaveBeenCalled();
  const cmd = raw.mock.calls[0][1];
  expect(cmd).toMatch(/flock 9[^]*undo[^]*systemd-run[^]*prepare[^]*: > "\$d\/pending"[^]*flock 9[^]*\[ -e "\$d\/pending" \][^]*apply/);
  expect(cmd).toContain("systemctl start mcp-undo.service");
  expect(spawnSync("sh", ["-n", "-c", script(cmd)]).status).toBe(0);
});

it.each([0, 255])("验证失败或首次断线都不带取消信号还原，首次退出码 %i", async (code) => {
  reply(code, "/run/mcp-undo.test", "断开");
  verify.mockResolvedValueOnce("登录失败");
  reply();
  expect(await change()).toEqual({ error: expect.stringContaining("已还原。") });
  expect(raw.mock.calls[1][1]).toContain("systemctl start mcp-undo.service");
  expect(raw.mock.calls[1][1]).not.toContain("stop mcp-undo.service");
  expect(raw.mock.calls[1][2]?.extra).toBeUndefined();
  const dir = raw.mock.calls[0][1].match(/\/run\/mcp-undo\.[0-9a-f]{8}/)![0];
  const cmd = raw.mock.calls[1][1];
  expect(cmd).toContain(dir);
  expect(cmd).toContain('[ ! -d "$d" ]; then r=5');
  expect(cmd).not.toContain("$d/pending");
  expect(spawnSync("sh", ["-n", "-c", script(cmd)]).status).toBe(0);
});

it.each([
  [44, "登录验证超过了定时还原期限，请重试。已还原。"],
  [43, `最后一步没做完：写入失败\n${retry}`],
  [45, `最后一步没做完：写入失败\n${noRetry}服务失败。`],
  [255, "没能确认改动有没有保留下来：没保留的话，主机会在 300 秒内自己还原。请过 5 分钟再查看。"],
  [41, "最后一步没做完：写入失败\n已还原。"],
] as const)("提交失败时按退出码 %i 说明主机状态", async (code, error) => {
  reply(0, "/run/mcp-undo.test\n"); reply(code, "服务失败", "写入失败");
  expect(await change()).toEqual({ error });
  const cmd = raw.mock.calls[1][1];
  expect(cmd).toContain(raw.mock.calls[0][1].match(/\/run\/mcp-undo\.[0-9a-f]{8}/)![0]);
  expect(cmd.indexOf('rm "$d/pending"')).toBeGreaterThan(cmd.indexOf("commit"));
  expect(spawnSync("sh", ["-n", "-c", script(cmd)]).status).toBe(0);
});

it("提交失败先放锁，首次还原失败留快照和定时器，再次还原成功才清理", async () => {
  reply(); reply(43); await change();
  const undo = script(raw.mock.calls[0][1]).split("<<'MCP_UNDO'\n")[1].split("\nMCP_UNDO")[0];
  expect(spawnSync("sh", ["-n", "-c", undo]).status).toBe(0);
  const cwd = mkdtempSync(join(tmpdir(), "guarded-"));
  const run = (lock: number) => spawnSync("sh", ["-c", `
id() { echo 0; }
flock() { return ${lock}; }
commit() { echo new > file; return 1; }
undo() { test -f ready; cp "$d/old" file; }
systemctl() {
  if [ "$1" = show ]; then echo "ExecStart={ argv[]=/bin/sh $d/undo.sh ; }"
  elif [ "$1" = is-active ]; then test ! -e fired
  elif [ "$1" = start ]; then
    ( : >&9 ) 2>/dev/null && exit 90
    ( ${undo} )
    return 0
  else touch stopped; fi
}
${script(raw.mock.calls[1][1]).replace(/\/run\/mcp-undo\.\w+/, "snapshot")}`], { cwd });
  const file = (path: string) => join(cwd, path);
  expect(spawnSync("sh", ["-c", "mkdir snapshot; echo old > snapshot/old; touch snapshot/pending"], { cwd }).status).toBe(0);
  expect(run(1).status).toBe(43);
  expect(existsSync(file("snapshot/pending"))).toBe(true);
  expect(existsSync(file("file"))).toBe(false);
  expect(run(0).status).toBe(43);
  expect(readFileSync(file("file"), "utf8")).toBe("new\n");
  expect(existsSync(file("snapshot/undoing"))).toBe(true);
  expect(existsSync(file("stopped"))).toBe(false);
  // 定时器已经到过点，不能再说主机会自己还原。
  writeFileSync(file("fired"), "");
  expect(run(0).status).toBe(45);
  expect(existsSync(file("stopped"))).toBe(false);
  writeFileSync(file("ready"), "");
  expect(run(0).status).toBe(41);
  expect(readFileSync(file("file"), "utf8")).toBe("old\n");
  expect(existsSync(file("snapshot"))).toBe(false);
  expect(existsSync(file("stopped"))).toBe(true);
});

it.each(["", "ExecStart=/bin/sh other/undo.sh"])("还原服务被回收或换成别人的 %j，不启动也不停定时器", async (unit) => {
  const cwd = mkdtempSync(join(tmpdir(), "restore-"));
  reply(); verify.mockResolvedValueOnce("登录失败");
  raw.mockImplementationOnce(async (_, cmd) => {
    const r = spawnSync("sh", ["-c", `mkdir snapshot
id() { echo 0; }
systemctl() {
  if [ "$*" = 'show mcp-undo.service -p ExecStart' ]; then echo '${unit}'
  else touch touched; fi
}
${script(cmd).replace(/\/run\/mcp-undo\.\w+/, "snapshot")}`], { cwd, encoding: "utf8" });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr, timeoutS: 60, timedOut: false };
  });
  expect(await change()).toEqual({ error: `登录失败\n${noRetry}找不到本次改动的还原服务。` });
  expect(existsSync(join(cwd, "touched"))).toBe(false);
  expect(existsSync(join(cwd, "snapshot"))).toBe(true);
});

it.each([5, 6])("首次断线后还原退出码为 %i，不能断言主机的状态", async (code) => {
  reply(255, "", "断线"); reply(code);
  expect(await change()).toEqual({ error: "断线\n没能确认是否还原：主机会在 300 秒内自己还原，期间不要重启它。" });
});

it.each([[5, "已还原。"], [6, retry], [255, "期间不要重启它"]] as const)("验证失败后按还原退出码 %i 报告状态", async (code, state) => {
  reply(0, "/run/mcp-undo.test"); reply(code, "服务失败");
  verify.mockResolvedValueOnce("登录失败");
  expect(await change()).toEqual({ error: expect.stringContaining(state) });
});

it("新连接遇到拒绝认证就停，其余错误最多试三次", async () => {
  reply(255, "", "Permission denied");
  expect(await canLogin("a", {}, undefined, 0)).toBe("Permission denied");
  expect(raw).toHaveBeenCalledTimes(1);
  reply(255); reply(255); reply();
  expect(await canLogin("a", {}, undefined, 0)).toBeNull();
  expect(raw).toHaveBeenCalledTimes(4);
  expect(raw).toHaveBeenLastCalledWith("a", "true", expect.objectContaining({ conn: {}, timeoutS: 15 }));
});
