import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { beforeEach, expect, it, vi } from "vitest";
import { runRaw, type ToolExtra } from "../src/tools/common.js";
import { canLogin, checkFile, guardedChange } from "../src/tools/guarded.js";

vi.mock(import("../src/tools/common.js"), async (original) => ({ ...await original(), runRaw: vi.fn() }));
const raw = vi.mocked(runRaw);
const reply = (code = 0, stdout = "", stderr = "") => raw.mockResolvedValueOnce({ code, stdout, stderr, timeoutS: 60, timedOut: false });
const verify = vi.fn(async (): Promise<string | null> => null);
const change = () => guardedChange("a", { prepare: "prepare", apply: "apply", undo: "undo", commit: "commit", verify }, { sudo: true, extra: {} as ToolExtra });
beforeEach(() => vi.resetAllMocks());

it("写前核对读到的文件内容，过期时拒绝", () => {
  const file = "test/guarded.test.ts", before = readFileSync(file, "utf8");
  const check = (s?: string) => spawnSync("sh", ["-c", checkFile(file, s)], { encoding: "utf8" });
  expect(check(before).status).toBe(0);
  expect(check(before + "x")).toMatchObject({ status: 1, stderr: expect.stringContaining(`${file} 刚被别的操作改过，请重试。`) });
  expect(check()).toMatchObject({ status: 1 });
  expect(spawnSync("sh", ["-c", checkFile("test/no-such-file")]).status).toBe(0);
});

it.each([[1, "主机没有改动。"], [41, "已还原。"], [42, "还原没有做完。"], [43, "还原失败"]] as const)("准备或应用失败，返回退出码 %i 对应的状态", async (code, state) => {
  reply(code, "", "出错");
  const result = await change();
  expect(result).toEqual({ error: expect.stringContaining(state) });
  expect(result).toEqual({ error: expect.stringContaining("出错") });
  expect(verify).not.toHaveBeenCalled();
  const cmd = raw.mock.calls[0][1];
  expect(cmd).toMatch(/flock -w 30 9[^]*undo[^]*systemd-run[^]*prepare[^]*: > "\$d\/pending"[^]*flock 9; \[ -e "\$d\/pending" \][^]*apply/);
  expect(cmd).toContain("systemctl start mcp-undo.service");
  expect(spawnSync("sh", ["-n", "-c", cmd.slice(7, -1).replaceAll("'\\''", "'")]).status).toBe(0);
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
  expect(cmd).toContain('[ ! -e "$d/pending" ]; then r=6');
  expect(spawnSync("sh", ["-n", "-c", cmd.slice(7, -1).replaceAll("'\\''", "'")]).status).toBe(0);
});

it.each([
  [44, "登录验证超过了定时还原期限，请重试。已还原。"],
  [6, "还原失败，需要检查主机：还原没有做完。"],
  [255, "没能确认改动有没有保留下来：没保留的话，主机会在 300 秒内自己还原。请过 5 分钟再查看。"],
  [1, "改动已经生效，登录也成功，但最后一步没做完，请检查主机：写入失败"],
] as const)("提交失败时按退出码 %i 说明主机状态", async (code, error) => {
  reply(0, "/run/mcp-undo.test\n"); reply(code, "", "写入失败");
  expect(await change()).toEqual({ error });
  const cmd = raw.mock.calls[1][1];
  expect(cmd).toContain(raw.mock.calls[0][1].match(/\/run\/mcp-undo\.[0-9a-f]{8}/)![0]);
  expect(cmd.indexOf('rm "$d/pending"')).toBeLessThan(cmd.indexOf("commit"));
});

it.each([5, 6])("首次断线后还原退出码为 %i，不能断言主机的状态", async (code) => {
  reply(255, "", "断线"); reply(code);
  expect(await change()).toEqual({ error: "断线\n没能确认是否还原：主机会在 300 秒内自己还原，期间不要重启它。" });
});

it.each([[5, "已还原。"], [6, "还原失败，需要检查主机：还原没有做完。"], [255, "期间不要重启它"]] as const)("验证失败后按还原退出码 %i 报告状态", async (code, state) => {
  reply(0, "/run/mcp-undo.test"); reply(code);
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
