import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { powershellCommand } from "../src/shell.js";
import { connArgs, probeHost } from "../src/ssh.js";
import { runRaw, type ToolExtra } from "../src/tools/common.js";
import {
  hostKind, LINUX_FIRMWARE_PREP, linuxStartScript, reboot, rebootLater, waitForBoot, waitForFirmware,
  WINDOWS_UPTIME, windowsBack, windowsRebootScript,
} from "../src/tools/reboot.js";

vi.mock("../src/hosts.js", () => ({ assertHost: vi.fn() }));
vi.mock(import("../src/ssh.js"), async (original) => ({ ...await original(), probeHost: vi.fn() }));
vi.mock(import("../src/tools/common.js"), async (original) => ({ ...await original(), runRaw: vi.fn() }));

// 假时钟：sleep 只把时间往前拨，不真等。
const fakeClock = () => {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => void (t += ms) };
};

describe("waitForBoot", () => {
  it("前三次连不上、第四次 boot_id 变了：报告已回来，停机约 15 秒", async () => {
    const reads = [null, null, null, "new"];
    const ticks: number[] = [];
    const r = await waitForBoot(async () => reads.shift() ?? null, "old", 300, (s) => ticks.push(s), fakeClock());
    expect(r).toEqual({ back: true, downS: 15 });
    expect(ticks).toEqual([0, 5, 10, 15]);
  });

  it("一直读到旧 boot_id 直到上限：报错写明重启命令可能没生效", async () => {
    let n = 0;
    const r = await waitForBoot(async () => (n++, "old"), "old", 300, undefined, fakeClock());
    expect(r).toEqual({ back: false, error: "等了 300 秒，boot_id 一直没变，重启命令可能没生效。" });
    expect(n).toBe(61);
  });

  it("到上限还连不上：报错写明主机还没回来", async () => {
    const r = await waitForBoot(async () => null, "old", 30, undefined, fakeClock());
    expect(r).toEqual({ back: false, error: "等了 30 秒主机还没回来，可能还在启动，稍后用 exec 再看看。" });
  });

  it("传回调时，开机时长小于已等的时间才算回来", async () => {
    const values = ["120", null, "2"];
    const r = await waitForBoot(async () => values.shift() ?? null, windowsBack, 30, undefined, fakeClock());
    expect(r).toEqual({ back: true, downS: 10 });
  });

  it("到上限仍能连上但查询失败，和主机掉线分开报错", async () => {
    const r = await waitForBoot(async () => "", "old", 30, undefined, fakeClock());
    expect(r).toEqual({ back: false, error: "等了 30 秒，主机连得上但查询一直失败，没法确认有没有重启过。" });
  });

  it("传回调时，直到上限仍未清零就报告没有重启迹象", async () => {
    const r = await waitForBoot(async () => "120", windowsBack, 30, undefined, fakeClock());
    expect(r).toEqual({ back: false, error: "等了 30 秒，主机一直没有重启过的迹象，重启命令可能没生效。" });
  });
});

describe("rebootLater", () => {
  it("命令立即返回，重启在后台、脱离当前 shell 执行", async () => {
    // 假的 systemctl 只留个记号，看它是不是在 shell 退出之后才被调用。
    const dir = mkdtempSync(join(tmpdir(), "ssh-mcp-reboot-"));
    const mark = join(dir, "rebooted");
    writeFileSync(join(dir, "systemctl"), `#!/bin/sh\necho "$@" > "${mark}"\n`, { mode: 0o755 });
    const t0 = Date.now();
    const r = spawnSync("/bin/sh", ["-c", `${rebootLater(1)}\necho started`], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
    });
    expect(r.stdout).toBe("started\n");
    expect(Date.now() - t0).toBeLessThan(800);
    expect(existsSync(mark)).toBe(false);
    // macOS 第一次运行新写的可执行文件可能要多等一会儿，所以轮询而不是固定等。
    for (let i = 0; i < 50 && !existsSync(mark); i++) await new Promise((resolve) => setTimeout(resolve, 100));
    expect(spawnSync("cat", [mark], { encoding: "utf8" }).stdout).toBe("reboot\n");
  }, 10_000);
});

describe("hostKind", () => {
  it.each([
    ["Linux", false, "linux"], ["MINGW64_NT-10.0-26100", true, "windows"], ["", false, "windows"], ["Darwin", false, null],
  ] as const)("os=%s，msys=%s", (os, msys, kind) => {
    expect(hostKind({ os, msys, timeout: false })).toBe(kind);
  });
});

describe("Windows 重启命令和开机时长", () => {
  it("普通重启不带 /fw，进 BIOS 时带 /fw", () => {
    expect(windowsRebootScript(false)).toContain("shutdown.exe /r /t 5");
    expect(windowsRebootScript(true)).toContain("shutdown.exe /r /fw /t 5");
  });
  it.each([["120", 30, false], ["10", 40, true], ["x", 40, false]] as const)("开机 %s 秒，已等 %i 秒", (up, t, back) => {
    expect(windowsBack(up, t)).toBe(back);
  });
});

describe("waitForFirmware", () => {
  it.each([
    { reads: ["old", null], expected: { state: "down", downS: 5 } },
    { reads: ["old", "new"], expected: { state: "booted" } },
    { reads: ["old", "old", "old"], expected: { state: "stuck" } },
  ])("等待结果 $expected.state", async ({ reads, expected }) => {
    const r = await waitForFirmware(async () => reads.shift() ?? null, (v) => v !== "old", 10, undefined, fakeClock());
    expect(r).toEqual(expected);
    expect(reads).toHaveLength(0);
  });
});

describe("Linux 进 BIOS 预检", () => {
  it.each([['s "na"', 0], ['s "no"', 0], ['s "challenge"', 0], ['s "yes"', 0], ['s "yes"', 1]] as const)(
    "能力检查返回 %s，设置命令退出码 %i", (cap, setCode) => {
      const dir = mkdtempSync(join(tmpdir(), "ssh-mcp-busctl-"));
      try {
        const calls = join(dir, "calls");
        writeFileSync(join(dir, "busctl"), `#!/bin/sh
echo "$*" >> "$CALLS"
case "$5" in
  CanRebootToFirmwareSetup) echo "$CAP";;
  SetRebootToFirmwareSetup) exit "$SET_CODE";;
esac\n`, { mode: 0o755 });
        const r = spawnSync("/bin/sh", ["-c", LINUX_FIRMWARE_PREP], {
          encoding: "utf8", env: { PATH: dir, CALLS: calls, CAP: cap, SET_CODE: String(setCode) },
        });
        const target = "call org.freedesktop.login1 /org/freedesktop/login1 org.freedesktop.login1.Manager";
        const check = `${target} CanRebootToFirmwareSetup\n`;
        if (cap === 's "yes"') {
          expect(readFileSync(calls, "utf8")).toBe(`${check}${target} SetRebootToFirmwareSetup b true\n`);
          expect(r.status).toBe(setCode);
        } else {
          expect(readFileSync(calls, "utf8")).toBe(check);
          expect(r.status).toBe(1);
          expect(r.stderr).toBe(`firmware setup not supported: CanRebootToFirmwareSetup returned ${cap}\n`);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("预检在确认 root 之后、后台重启之前，普通重启不做预检", () => {
    const script = linuxStartScript(true);
    expect(script).toContain(LINUX_FIRMWARE_PREP);
    expect(script.indexOf("id -u")).toBeLessThan(script.indexOf(LINUX_FIRMWARE_PREP));
    expect(script.indexOf(LINUX_FIRMWARE_PREP)).toBeLessThan(script.indexOf(rebootLater(2)));
    expect(linuxStartScript(false)).not.toContain("busctl");
  });
});

describe("reboot 按系统执行", () => {
  const host = "test-host";
  const oldId = "0b32a5bf-c610-4b8d-a752-9af4178358d2";
  const newId = "38ed3799-8c88-41ba-a7dc-fcee356ebebc";
  const extra = { signal: new AbortController().signal } as ToolExtra;
  const result = (code: number, stdout = "", stderr = "") => ({ code, stdout, stderr, timedOut: false, timeoutS: 15 });
  afterEach(() => { vi.resetAllMocks(); vi.useRealTimers(); });

  it("不支持 Darwin，不发重启命令", async () => {
    vi.mocked(probeHost).mockResolvedValue({ timeout: false, msys: false, os: "Darwin" });
    const r = await reboot({ host, wait: 30 }, extra);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toBe("reboot 不支持 Darwin 主机，只支持 Linux 和 Windows，没有重启。");
    expect(runRaw).not.toHaveBeenCalled();
  });

  it("Windows 的 shutdown 失败就返回退出码，不进入等待", async () => {
    vi.mocked(probeHost).mockResolvedValue({ timeout: false, msys: false, os: "" });
    vi.mocked(runRaw).mockResolvedValueOnce(result(5, "", '#< CLIXML\r\n<Objs><S S="Error">shutdown.exe exited with 5</S></Objs>'));
    const r = await reboot({ host, wait: 30, firmware_setup: true, sudo: true }, extra);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toBe("Windows 主机不用 sudo，已忽略 sudo 和 pswd。\nexit=5\n[stderr]\nshutdown.exe exited with 5");
    expect(runRaw).toHaveBeenCalledTimes(1);
    expect(runRaw).toHaveBeenCalledWith(host, powershellCommand("powershell", windowsRebootScript(true)), { posix: false, conn: undefined, extra });
    expect(probeHost).toHaveBeenCalledWith(host, undefined, extra.signal);
  });

  it("Linux 起始命令失败时保留退出码和报错，并标成错误", async () => {
    vi.mocked(probeHost).mockResolvedValue({ timeout: false, msys: false, os: "Linux" });
    vi.mocked(runRaw).mockResolvedValueOnce(result(1, "", "not root: pass sudo"));
    const r = await reboot({ host, wait: 30 }, extra);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toBe("exit=1\n[stderr]\nnot root: pass sudo");
    expect(runRaw).toHaveBeenCalledTimes(1);
  });

  it("Linux 只比较最后一个 boot_id，登录时间变化或读不到编号都不算重启", async () => {
    vi.useFakeTimers();
    vi.mocked(probeHost).mockResolvedValue({ timeout: false, msys: false, os: "Linux" });
    vi.mocked(runRaw).mockResolvedValueOnce(result(0, `10:00 ${newId}\n${oldId}\n`))
      .mockResolvedValueOnce(result(0, `10:01\n${oldId}\n`)).mockResolvedValueOnce(result(0, "10:02\n"))
      .mockResolvedValueOnce(result(0, `10:03\n${newId}\n`)).mockResolvedValueOnce(result(0, "none"));
    const pending = reboot({ host, wait: 30 }, extra);
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await pending).content[0].text).toContain("重启完成：约 10 秒后回来，boot_id 已变。");
  });

  it.each(["user@host: Permission denied (publickey).", "Host key verification failed."])("进 BIOS 时 %s 不算掉线", async (message) => {
    vi.mocked(probeHost).mockResolvedValue({ timeout: false, msys: false, os: "Linux" });
    vi.mocked(runRaw).mockResolvedValueOnce(result(0, oldId)).mockResolvedValueOnce(result(255, "", message + "\n"));
    const r = await reboot({ host, wait: 30, firmware_setup: true }, extra);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toBe(`主机连得上，但登录被拒绝：${message}。没法确认有没有重启进设置界面。`);
  });

  it("Windows 进 BIOS 时查询失败不算掉线，直到 ssh 返回 255；sudo: false 不提示已忽略", async () => {
    vi.useFakeTimers();
    vi.mocked(probeHost).mockResolvedValue({ timeout: false, msys: false, os: "" });
    vi.mocked(runRaw).mockResolvedValueOnce(result(0)).mockResolvedValueOnce(result(1)).mockResolvedValueOnce(result(255));
    const pending = reboot({ host, wait: 30, firmware_setup: true, sudo: false }, extra);
    await vi.advanceTimersByTimeAsync(5000);
    const r = await pending;
    expect(r.content[0].text).toBe("已发出重启进 BIOS/UEFI 设置的命令：约 5 秒后主机掉线。有没有停在设置界面，要到机器前确认。");
    expect(runRaw).toHaveBeenCalledTimes(3);
  });

  it.each(["Linux", ""])('os=%j 进 BIOS 一直没掉线时，只有 Linux 提示清除已设的固件标记', async (os) => {
    vi.useFakeTimers();
    vi.mocked(probeHost).mockResolvedValue({ timeout: false, msys: false, os });
    vi.mocked(runRaw).mockResolvedValue(result(0, os === "Linux" ? oldId : "120"));
    const pending = reboot({ host, wait: 30, firmware_setup: true }, extra);
    await vi.advanceTimersByTimeAsync(30_000);
    const r = await pending;
    expect(r.isError).toBe(true);
    const warning = "进 BIOS/UEFI 设置的标记已经设好，下一次重启会停在设置界面；不需要时以 root 运行 busctl call org.freedesktop.login1 /org/freedesktop/login1 org.freedesktop.login1.Manager SetRebootToFirmwareSetup b false 清掉。";
    expect(r.content[0].text).toBe("等了 30 秒主机一直没掉线，重启命令可能没生效。" + (os === "Linux" ? warning : ""));
  });

  it("带 conn 时启动探测和重启后的查询保留实际参数与取消信号", async () => {
    const conn = { port: 2222, user: "other" };
    vi.mocked(probeHost).mockResolvedValue({ timeout: false, msys: false, os: "Linux" });
    vi.mocked(runRaw).mockResolvedValueOnce(result(0, oldId)).mockResolvedValueOnce(result(0, newId))
      .mockResolvedValueOnce(result(0, "none"));
    expect((await reboot({ host, wait: 30, conn }, extra)).isError).not.toBe(true);
    expect(probeHost).toHaveBeenCalledWith(host, connArgs(host, conn), extra.signal);
    expect(runRaw).toHaveBeenNthCalledWith(2, host, "cat /proc/sys/kernel/random/boot_id", { conn, extra, timeoutS: 15 });
  });

  it("Windows 新连接读开机时长，回来后排除退出码为 1077 的服务", async () => {
    vi.useFakeTimers();
    vi.mocked(probeHost).mockResolvedValue({ timeout: true, msys: true, os: "MSYS_NT-10.0" });
    vi.mocked(runRaw).mockResolvedValueOnce(result(0)).mockResolvedValueOnce(result(0, "120"))
      .mockResolvedValueOnce(result(0, "2")).mockResolvedValueOnce(result(0, "none", '#< CLIXML\r\n<Objs><Obj S="progress"></Obj></Objs>'));
    const pending = reboot({ host, wait: 30, sudo: true, pswd: "ignored" }, extra);
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(Date.now() + 86_400_000); // 墙钟跳过一天，实际等待仍是五秒。
    await vi.advanceTimersByTimeAsync(5000);
    const r = await pending;
    expect(r.content[0].text).toBe("Windows 主机不用 sudo，已忽略 sudo 和 pswd。\n重启完成：约 5 秒后回来，开机时长已清零。\nexit=0\nnone");
    expect(runRaw).toHaveBeenNthCalledWith(2, host, powershellCommand("powershell", WINDOWS_UPTIME), { posix: false, timeoutS: 15, conn: undefined, extra });
    const after = vi.mocked(runRaw).mock.calls[3][1];
    const query = Buffer.from(after.split(" ").at(-1)!, "base64").toString("utf16le");
    expect(query).toContain("LastBootUpTime");
    expect(query).toContain("ExitCode <> 1077");
  });
});
