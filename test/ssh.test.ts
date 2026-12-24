import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  clampTimeout, connArgs, Gate, KILL_GRACE_S, MAX_TIMEOUT_S, parseProbe, probeHost, remoteTimeoutWrap, runSsh, sudoWrap,
  SUDO_BAD_PW, SUDO_SOME_NOPASSWD, Tap,
} from "../src/ssh.js";

// 给 probeHost、runSsh 用的 ssh 是假的；下面 shell 层面的测试仍用真的 spawnSync。假 ssh 依次输出 queue 里的
// 内容（空了就用 stdout），把收到的标准输入记进 stdins；指定私钥时先问口令，再连问两次密码。
const fakeSsh = vi.hoisted(() => ({
  calls: [] as string[][],
  envs: [] as (NodeJS.ProcessEnv | undefined)[],
  askpass: [] as { status: number | null; stdout: string }[],
  stdins: [] as Promise<Buffer>[],
  queue: [] as (string | Buffer)[],
  codes: [] as (number | null)[],
  kills: [] as ReturnType<typeof vi.fn>[],
  closes: [] as (() => void)[],
  manual: false,
  stdout: "",
  delay: 1,
  inspect: undefined as ((args: string[]) => void) | undefined,
}));
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return {
    ...real,
    spawn: (cmd: string, args: string[], opts?: { env?: NodeJS.ProcessEnv }) => {
      fakeSsh.inspect?.(args);
      fakeSsh.calls.push([cmd, ...args]);
      fakeSsh.envs.push(opts?.env);
      const askpass = opts?.env?.SSH_ASKPASS;
      if (askpass) {
        const prompts = ["Password:", "Password:"];
        if (args.includes("-i")) prompts.unshift("Enter passphrase for key 'id':");
        for (const prompt of prompts) fakeSsh.askpass.push(real.spawnSync(askpass, [prompt], { env: opts.env, encoding: "utf8" }));
      }
      const kill = vi.fn(() => true);
      fakeSsh.kills.push(kill);
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        stdin: new PassThrough(),
        kill,
      });
      const got: Buffer[] = [];
      child.stdin.on("data", (d: Buffer) => got.push(d));
      fakeSsh.stdins.push(new Promise((resolve) => child.stdin.on("end", () => resolve(Buffer.concat(got)))));
      const out = fakeSsh.queue.shift() ?? fakeSsh.stdout;
      const code = fakeSsh.codes.length ? fakeSsh.codes.shift()! : 0;
      let closed = false;
      fakeSsh.closes.push(() => {
        if (closed) return;
        closed = true;
        child.stdout.end(out);
        child.stderr.end();
        child.emit("close", code);
      });
      if (!fakeSsh.manual) {
        // 和真的子进程一样，标准输出读完才发 close。
        child.stdout.on("end", () => setTimeout(() => child.emit("close", code), 5));
        setTimeout(() => {
          child.stdout.end(out);
          child.stderr.end();
        }, fakeSsh.delay);
      }
      return child;
    },
  };
});

describe("parseProbe", () => {
  it.each([
    ["os=Linux\n", "Linux"], ["os=MINGW64_NT-10.0-26100\n", "MINGW64_NT-10.0-26100"],
    ["os=\n", ""], ["os=  Darwin \r\n", "Darwin"], ["no uname\n", ""],
  ])("读取系统名：%j", (out, os) => {
    expect(parseProbe(out).os).toBe(os);
  });

  it("认 GNU 和 uutils 的 timeout，其余不认", () => {
    const timeout = (line: string) => parseProbe(line).timeout;
    expect(timeout("timeout (GNU coreutils) 9.1\n")).toBe(true);
    expect(timeout("timeout (uutils coreutils) 0.0.27\n")).toBe(true);
    expect(timeout("")).toBe(false); // busybox、cmd.exe，或者根本没有 timeout
    expect(timeout("timeout version 1.0\n")).toBe(false);
  });

  it("能把 Git Bash、MSYS2 和 Cygwin 主机与其他主机区分开", () => {
    const os = (name: string) => parseProbe(`timeout (GNU coreutils) 8.32\nos=${name}\n`).msys;
    expect(os("MINGW64_NT-10.0-22631")).toBe(true);
    expect(os("MSYS_NT-10.0")).toBe(true);
    expect(os("CYGWIN_NT-10.0")).toBe(true);
    expect(os("Linux")).toBe(false);
    expect(os("Darwin")).toBe(false);
  });

  it("从第一行判断是否支持 timeout，没有这一行也能解析", () => {
    expect(parseProbe("timeout (GNU coreutils) 8.32\nos=MINGW64_NT-10.0\n")).toEqual({ timeout: true, msys: true, os: "MINGW64_NT-10.0" });
    expect(parseProbe("\nos=Darwin\n")).toEqual({ timeout: false, msys: false, os: "Darwin" });
  });
});

describe("probeHost", () => {
  it("每台主机只探测一次，结果缓存下来", async () => {
    fakeSsh.calls.length = 0;
    fakeSsh.stdout = "timeout (GNU coreutils) 8.32\nos=MINGW64_NT-10.0-22631\n";
    expect(await probeHost("probe-once")).toEqual({ timeout: true, msys: true, os: "MINGW64_NT-10.0-22631" });
    expect(await probeHost("probe-once")).toEqual({ timeout: true, msys: true, os: "MINGW64_NT-10.0-22631" });
    expect(fakeSsh.calls).toHaveLength(1);
    expect(fakeSsh.calls[0].at(-1)).toContain("uname -s");
  });

  it("已取消的探测不读取或清空预热缓存，也不启动 ssh", async () => {
    fakeSsh.calls.length = 0;
    fakeSsh.stdout = "os=Linux\n";
    expect((await probeHost("probe-cached-cancel")).os).toBe("Linux");
    const controller = new AbortController();
    controller.abort();
    expect((await probeHost("probe-cached-cancel", undefined, controller.signal)).failure?.cancelled).toBe(true);
    expect((await probeHost("probe-cached-cancel")).os).toBe("Linux");
    expect(fakeSsh.calls).toHaveLength(1);
  });

  it("同别名首次十个并发调用共享一次探测", async () => {
    fakeSsh.calls.length = 0;
    fakeSsh.stdout = "os=Linux\n";
    const results = await Promise.all(Array.from({ length: 10 }, () => probeHost("probe-concurrent")));
    expect(results.every((r) => r.os === "Linux")).toBe(true);
    expect(fakeSsh.calls).toHaveLength(1);
  });

  it("带 conn 不读写默认缓存，也不共享进行中的默认探测", async () => {
    fakeSsh.calls.length = 0;
    fakeSsh.queue.push("os=Linux\n", "os=Darwin\n");
    const [normal, override] = await Promise.all([
      probeHost("probe-isolated"), probeHost("probe-isolated", { args: ["-p", "2222"] }),
    ]);
    expect(normal.os).toBe("Linux");
    expect(override.os).toBe("Darwin");
    for (const args of [["-l", "other"], ["-o", "HostName=localhost"], []]) {
      fakeSsh.queue.push("os=FreeBSD\n");
      expect((await probeHost("probe-isolated", { args })).os).toBe("FreeBSD");
      expect((await probeHost("probe-isolated")).os).toBe("Linux");
    }
    expect(fakeSsh.calls).toHaveLength(5);
    fakeSsh.queue.push("os=Darwin\n", "os=Linux\n");
    expect((await probeHost("probe-conn-first", { args: [] })).os).toBe("Darwin");
    expect((await probeHost("probe-conn-first")).os).toBe("Linux");
    expect(fakeSsh.calls).toHaveLength(7);
    const controller = new AbortController();
    const cancelled = probeHost("probe-isolated", { args: [] }, controller.signal);
    await Promise.resolve();
    controller.abort();
    expect((await cancelled).failure?.cancelled).toBe(true);
    expect(fakeSsh.kills.at(-1)).toHaveBeenCalledOnce();
    expect((await probeHost("probe-isolated")).os).toBe("Linux");
  });

  it("一个等待者取消时只退出自己，其他等待者仍得到结果", async () => {
    fakeSsh.calls.length = fakeSsh.kills.length = 0;
    const controller = new AbortController();
    fakeSsh.stdout = "os=Linux\n";
    const first = probeHost("probe-one-cancel", undefined, controller.signal);
    const second = probeHost("probe-one-cancel");
    await Promise.resolve();
    controller.abort();
    expect((await first).failure?.cancelled).toBe(true);
    expect(fakeSsh.kills[0]).not.toHaveBeenCalled();
    expect((await second).os).toBe("Linux");
    expect((await probeHost("probe-one-cancel")).os).toBe("Linux");
    expect(fakeSsh.calls).toHaveLength(1);
  });

  it.each([1, 2])("全部 %i 个等待者取消时停止底层探测，下次重新探测", async (count) => {
    fakeSsh.calls.length = fakeSsh.kills.length = 0;
    const host = `probe-all-cancel-${count}`;
    const controllers = Array.from({ length: count }, () => new AbortController());
    const pending = controllers.map((c) => probeHost(host, undefined, c.signal));
    await Promise.resolve();
    controllers.forEach((c) => c.abort());
    expect((await Promise.all(pending)).every((r) => r.failure?.cancelled)).toBe(true);
    expect(fakeSsh.kills[0]).toHaveBeenCalledOnce();
    fakeSsh.stdout = "os=Linux\n";
    expect((await probeHost(host)).os).toBe("Linux");
    expect(fakeSsh.calls).toHaveLength(2);
  });

  it("最后一个等待者取消后同一步重入会启动新探测，不接收旧的 255", async () => {
    fakeSsh.calls.length = fakeSsh.closes.length = 0;
    fakeSsh.manual = true;
    fakeSsh.queue.push("os=Darwin\n", "os=Linux\n");
    fakeSsh.codes.push(255, 0);
    const controller = new AbortController();
    try {
      const old = probeHost("probe-cancel-reenter", undefined, controller.signal);
      await Promise.resolve();
      controller.abort();
      const next = probeHost("probe-cancel-reenter");
      await Promise.resolve();
      expect(fakeSsh.calls).toHaveLength(2);
      fakeSsh.closes.forEach((close) => close());
      expect((await old).failure?.cancelled).toBe(true);
      expect((await next).os).toBe("Linux");
      expect((await probeHost("probe-cancel-reenter")).os).toBe("Linux");
      expect(fakeSsh.calls).toHaveLength(2);
    } finally {
      fakeSsh.closes.forEach((close) => close());
      fakeSsh.manual = false; fakeSsh.queue.length = fakeSsh.codes.length = 0;
    }
  });

  it.each([0, 1, 2, 3, 4, 5, 6, 7, 8])("ssh 正常关闭后经过 %i 个微任务取消，返回结果与缓存状态严格一致", async (ticks) => {
    fakeSsh.calls.length = fakeSsh.closes.length = 0;
    fakeSsh.manual = true;
    const host = `probe-close-cancel-${ticks}`;
    const controller = new AbortController();
    fakeSsh.stdout = "os=Linux\n";
    try {
      const pending = probeHost(host, undefined, controller.signal);
      await Promise.resolve();
      fakeSsh.closes[0]();
      for (let i = 0; i < ticks; i++) await Promise.resolve();
      controller.abort();
      const first = await pending;
      fakeSsh.stdout = "os=Darwin\n";
      const next = probeHost(host);
      await Promise.resolve();
      if (first.failure?.cancelled) {
        expect(fakeSsh.calls).toHaveLength(2);
        fakeSsh.closes[1]();
        expect((await next).os).toBe("Darwin");
      } else {
        expect(first.os).toBe("Linux");
        expect(fakeSsh.calls).toHaveLength(1);
        expect((await next).os).toBe("Linux");
      }
    } finally { fakeSsh.closes.forEach((close) => close()); fakeSsh.manual = false; }
  });

  it.each([255, null, "timeout"] as const)("失败 %j 不缓存，并发调用后可以重新探测", async (failure) => {
    vi.useFakeTimers();
    fakeSsh.calls.length = 0;
    const host = `probe-failure-${failure}`;
    if (failure === "timeout") fakeSsh.delay = 16000;
    else fakeSsh.codes.push(failure);
    try {
      const pending = Promise.all([probeHost(host), probeHost(host)]);
      await vi.advanceTimersByTimeAsync(15000);
      for (const r of await pending) expect(r.failure).toMatchObject(
        failure === "timeout" ? { timedOut: true } : { code: failure },
      );
      fakeSsh.delay = 1;
      fakeSsh.stdout = "os=Linux\n";
      const next = probeHost(host);
      await vi.advanceTimersByTimeAsync(10);
      expect((await next).os).toBe("Linux");
      expect(fakeSsh.calls).toHaveLength(2);
    } finally { fakeSsh.delay = 1; vi.useRealTimers(); }
  });

});

describe("connArgs", () => {
  // 临时的 ssh config 和 known_hosts；主机密钥用 ssh-keygen 现生成一把。
  const dir = mkdtempSync(join(tmpdir(), "ssh-mcp-conn-"));
  const kh = join(dir, "known_hosts");
  const config = join(dir, "config");
  const key = join(dir, "id");
  writeFileSync(kh, "");
  writeFileSync(
    config,
    ["Host t", "  HostName 10.9.8.7", "  Port 2222", `  UserKnownHostsFile ${kh}`, "  GlobalKnownHostsFile /dev/null", "Host j"].join(
      "\n",
    ),
  );
  spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);

  it("每个字段生成对应的 ssh 选项", () => {
    const { args, password } = connArgs("t", { port: 2200, user: "root", identity: key, jump: "j" }, config);
    expect(args.slice(0, 4)).toEqual(["-J", "j", "-p", "2200"]);
    const line = args.join(" ");
    for (const part of ["-J j", "-p 2200", "-l root", `-i ${key} -o IdentitiesOnly=yes`]) expect(line).toContain(part);
    expect(password).toBeUndefined();
  });

  it("跳板不是别名、密钥文件不存在时拒绝", () => {
    expect(() => connArgs("t", { jump: "10.0.0.1" }, config)).toThrow(/未知主机「10\.0\.0\.1」/);
    expect(() => connArgs("t", { identity: join(dir, "none") }, config)).toThrow(/不是本机上的文件/);
  });

  it("ssh -G 只列出指定密钥，跳板仍读原配置，调用后删除临时配置", async () => {
    const source = join(dir, "identity-config");
    writeFileSync(source, `Host t\n IdentityFile ${dir}/old\n CertificateFile ${dir}/cert\n IdentityAgent "${dir}/Group Containers/agent.sock"\n ControlPath "${dir}/shared sockets/%C"\n ProxyJump j\nHost j\n HostName localhost\n IdentityFile ${dir}/jump\n`);
    let file = "";
    fakeSsh.inspect = (args) => {
      file = args[args.indexOf("-F") + 1];
      expect(statSync(file).mode & 0o777).toBe(0o600);
      const config = (opts: string[]) => {
        const r = spawnSync("ssh", ["-G", ...opts], { encoding: "utf8" });
        expect(r.status, r.stderr).toBe(0);
        return r.stdout;
      };
      const target = config(args.slice(0, -1));
      expect(target).toContain(`identityagent ${dir}/Group Containers/agent.sock`);
      expect(readFileSync(file, "utf8")).toContain(`controlpath "${dir}/shared sockets/`);
      expect(target.match(/^(identityfile|certificatefile) .*$/gm)).toEqual([`identityfile ${key}`]);
      expect(target).toContain("proxyjump j");
      expect(config(["-F", file, "j"])).toContain(`identityfile ${dir}/jump`);
    };
    try { await runSsh("t", "true", { conn: connArgs("t", { identity: key }, source) }); }
    finally { fakeSsh.inspect = undefined; }
    expect(file).not.toBe("");
    expect(existsSync(file)).toBe(false);
  });

  it("改 HostName 时要求对端主机密钥和别名原来的记录一致，没有记录就拒绝", () => {
    expect(() => connArgs("t", { hostname: "100.64.0.2" }, config)).toThrow(/known_hosts 里没有「t」的主机密钥/);
    const pub = readFileSync(`${key}.pub`, "utf8").split(" ").slice(0, 2).join(" ");
    writeFileSync(kh, `[10.9.8.7]:2222 ${pub}\n`);
    expect(connArgs("t", { hostname: "100.64.0.2" }, config).args.join(" ")).toContain(
      "-o HostName=100.64.0.2 -o HostKeyAlias=[10.9.8.7]:2222 -o StrictHostKeyChecking=yes",
    );
  });

  it("多个 known_hosts 路径含空格时仍能核对主机密钥，指定私钥后逐个保留路径", () => {
    const source = join(dir, "spaces-config"), file = join(dir, "my known hosts");
    const global = join(dir, "global hosts");
    writeFileSync(global, "");
    writeFileSync(source, `Host t\n UserKnownHostsFile ${dir}/missing "${file}"\n GlobalKnownHostsFile "${global}" /dev/null\n`);
    writeFileSync(file, `t ${readFileSync(`${key}.pub`, "utf8")}`);
    const conn = connArgs("t", { hostname: "100.64.0.2", identity: key }, source);
    expect(conn.args).toContain("HostKeyAlias=t");
    expect(conn.identityConfig).toContain(`userknownhostsfile "${dir}/missing" "${file}"\n`);
    expect(conn.identityConfig).toContain(`globalknownhostsfile "${global}" "/dev/null"\n`);
    // 名字的前半段恰好也是个文件时，仍认完整的那个。
    writeFileSync(join(dir, "my"), "");
    expect(connArgs("t", { identity: key }, source).identityConfig).toContain(`userknownhostsfile "${dir}/missing" "${file}"\n`);
  });

  it("同时带私钥和密码时先试私钥，询问私钥口令不占用唯一一次密码", async () => {
    fakeSsh.askpass.length = 0;
    const conn = connArgs("t", { identity: key, password: "pw" }, config);
    expect(conn.args).toContain("PreferredAuthentications=publickey,password,keyboard-interactive");
    await runSsh("t", "true", { conn });
    expect(fakeSsh.askpass.map((r) => [r.status, r.stdout])).toEqual([[1, ""], [0, "pw\n"], [1, ""]]);
  });

  it("带密码时开 askpass 登录，只试一次，第一次连接记下主机密钥", () => {
    const { args, password } = connArgs("t", { password: "pw" }, config);
    expect(password).toBe("pw");
    expect(args).toContain("PreferredAuthentications=password,keyboard-interactive");
    const line = args.join(" ");
    for (const part of ["BatchMode=no", "NumberOfPasswordPrompts=1", "StrictHostKeyChecking=accept-new"]) {
      expect(line).toContain(part);
    }
    expect(args).not.toContain("pw");
  });
});

it("所有目标连接禁用复用，启用心跳，conn 的 BatchMode=no 优先", async () => {
  fakeSsh.calls.length = 0;
  for (const host of ["cm-a", "cm-b", "cm-a"]) await runSsh(host, "true");
  await runSsh("cm-a", "true", { conn: connArgs("cm-a", { password: "pw" }) });
  for (const call of fakeSsh.calls) {
    for (const option of ["ControlMaster=no", "ControlPath=none", "ControlPersist=no", "ServerAliveInterval=15",
      "ServerAliveCountMax=3", "ConnectionAttempts=1", "BatchMode=yes", "ConnectTimeout=10", "StdinNull=no"]) expect(call).toContain(option);
    expect(call).toContain("-T");
    expect(call).not.toContain("ControlMaster=auto");
  }
  expect(fakeSsh.calls[3].filter((a) => a.startsWith("BatchMode="))).toEqual(["BatchMode=no", "BatchMode=yes"]);
});

it("第九个连接排队时也发进度，超时和耗时只计实际运行时间", async () => {
  vi.useFakeTimers();
  fakeSsh.delay = 11_000;
  try {
    const onTick = vi.fn();
    const running = Array.from({ length: 8 }, () => runSsh("queue", "true"));
    const pending = runSsh("queue", "true", { onTick, timeoutS: 12 });
    await vi.advanceTimersByTimeAsync(30_000);
    await Promise.all(running);
    expect(onTick.mock.calls).toEqual([[10], [20]]);
    expect(await pending).toMatchObject({ code: 0, durationMs: 11_005, timedOut: false });
  } finally { fakeSsh.delay = 1; vi.useRealTimers(); }
});

it("没有空白的超长输出只在 UTF-8 字符边界截断", async () => {
  fakeSsh.queue.push("字".repeat(2_796_203)); // 比 8 MiB 多一个字节。
  const r = await runSsh("large", "true");
  expect(r.omitted).toEqual({ stdout: 3, stderr: 0 });
  expect(r.stdout).not.toContain("�");
  expect(r.stdout).toContain("字\n...[输出过大，中间省略 3 字节]...\n字");
});

describe("runSsh 带密码", () => {
  it("密码经 askpass 交给 ssh，只给一次，不进命令行，用完删掉 askpass", async () => {
    fakeSsh.calls.length = 0;
    fakeSsh.envs.length = 0;
    fakeSsh.askpass.length = 0;
    await runSsh("conn-pw", "true", { conn: connArgs("conn-pw", { password: "s3cret" }) });
    expect(fakeSsh.calls[0].slice(0, 3)).toEqual(["ssh", "-o", "BatchMode=no"]);
    expect(fakeSsh.calls[0].join(" ")).not.toContain("s3cret");
    const env = fakeSsh.envs[0]!;
    expect(env.SSH_ASKPASS_REQUIRE).toBe("force");
    expect(fakeSsh.askpass.map((r) => [r.status, r.stdout])).toEqual([[0, "s3cret\n"], [1, ""]]);
    expect(existsSync(env.SSH_ASKPASS!)).toBe(false);
  });
});

describe("runSsh 流式", () => {
  it("A 的标准输出边读边写进 B 的标准输入，字节数和 sha256 都对得上", async () => {
    const data = randomBytes(5_000_000);
    fakeSsh.stdins.length = 0;
    fakeSsh.queue.push(data, "");
    const tap = new Tap();
    await Promise.all([runSsh("pipe-a", "cat big", { stdout: tap }), runSsh("pipe-b", "sha256sum", { stdin: tap })]);
    const got = await fakeSsh.stdins[1];
    expect(got.equals(data)).toBe(true);
    expect(tap.bytes).toBe(5_000_000);
    expect(tap.sha256()).toBe(createHash("sha256").update(data).digest("hex"));
  });
});

describe("clampTimeout", () => {
  it("默认 60，并限制在 1..MAX_TIMEOUT_S 之间", () => {
    expect(clampTimeout()).toBe(60);
    expect(clampTimeout(0)).toBe(1);
    expect(clampTimeout(1800)).toBe(1800);
    expect(clampTimeout(99999)).toBe(MAX_TIMEOUT_S);
  });
});

describe("remoteTimeoutWrap", () => {
  // 用一个假的 `timeout` 代替 coreutils：记下收到的选项，再运行后面的命令。
  const bin = mkdtempSync(join(tmpdir(), "ssh-mcp-timeout-"));
  writeFileSync(join(bin, "timeout"), '#!/bin/sh\necho "timeout-args: $1 $2 $3" >&2\nshift 3\nexec "$@"\n');
  chmodSync(join(bin, "timeout"), 0o755);
  // 主机的登录 shell 收到包装后的字符串，和 sshd 传过去的一样。
  const login = (cmd: string, input = "") =>
    spawnSync("/bin/sh", ["-c", cmd], {
      input,
      encoding: "utf8",
      env: { PATH: `${bin}:${process.env.PATH}`, SHELL: "/bin/sh" },
    });

  it("把时限交给 timeout，命令原样传过去", () => {
    const cmd = `printf '%s|' "a b" 'it'"'"'s' "$((2+3))" \`echo tick\`; echo; exit 3`;
    const direct = login(cmd);
    const wrapped = login(remoteTimeoutWrap(cmd, 7));
    expect(wrapped.stdout).toBe(direct.stdout);
    expect(wrapped.stdout).toBe("a b|it's|5|tick|\n");
    expect(wrapped.status).toBe(3);
    expect(wrapped.stderr).toContain(`timeout-args: -k ${KILL_GRACE_S} 7`);
  });

  it("标准输入照常传给命令", () => {
    expect(login(remoteTimeoutWrap("cat", 5), "from stdin\n").stdout).toBe("from stdin\n");
  });

  it("非 MSYS 主机保留 sh 传回退出码，仍用 $SHELL 运行命令", () => {
    expect(remoteTimeoutWrap("uptime", 7)).toBe(`sh -c 'timeout -k 5 "$0" "\${SHELL:-sh}" -c "$1"; exit $?' 7 'uptime'`);
  });

  it("MSYS 主机上用 MSYS 自己的 bash，先 TERM，5 秒后 KILL", () => {
    const wrapped = remoteTimeoutWrap("uptime", 7, true);
    expect(wrapped).toBe(`sh -c 'timeout -k 5 "$0" /usr/bin/bash -c "$1"; exit $?' 7 'uptime'`);
    expect(wrapped).not.toContain("SHELL");
  });

  it.skipIf(!existsSync("/usr/bin/bash"))("MSYS 主机上命令也原样传过去", () => {
    const cmd = `printf '%s|' "a b" "$((2+3))"; echo; exit 4`;
    const r = login(remoteTimeoutWrap(cmd, 7, true), "");
    expect(r.stdout).toBe("a b|5|\n");
    expect(r.status).toBe(4);
    expect(r.stderr).toContain(`timeout-args: -k ${KILL_GRACE_S} 7`);
  });
});

describe("sudoWrap", () => {
  // 假 sudo：FAKE_SUDO_PW 为空表示免密；否则 -n 时直接失败，-A 时最多问 askpass 3 次，对上才运行命令。
  // 真 sudo 运行命令前会清掉环境变量，这个不清，好检查命令里看不到密码变量。
  const bin = mkdtempSync(join(tmpdir(), "ssh-mcp-sudo-"));
  writeFileSync(join(bin, "id"), "#!/bin/sh\necho 1000\n", { mode: 0o755 });
  writeFileSync(
    join(bin, "sudo"),
    `#!/bin/sh
A=; while :; do case "$1" in -n|-H) shift;; -A) A=1; shift;; --) shift; break;; *) break;; esac; done
[ "$1:$FAKE_SUDO_PW" = -l:partial ] && { echo 'NOPASSWD: /bin/cat'; exit 0; }
[ "$1:$FAKE_SUDO_PW" = -v:denied ] && { echo 'sudo: denied' >&2; exit 1; }
[ "$1:$FAKE_SUDO_PW" = -v:never ] && exit 0
[ "$FAKE_SUDO_PW" = mixed ] && [ "$1" != -v ] && FAKE_SUDO_PW=
if [ -n "$FAKE_SUDO_PW" ]; then
  [ -n "$A" ] || { echo "sudo: a password is required" >&2; exit 1; }
  i=0; ok=
  while [ $i -lt 3 ]; do
    got=$("$SUDO_ASKPASS" "[sudo] password: ") || break
    i=$((i+1))
    [ "$got" = "$FAKE_SUDO_PW" ] && { ok=1; break; }
    echo "Sorry, try again." >&2
    [ "$FAKE_SUDO_PW" = once ] && break
  done
  [ -n "$ok" ] || { echo "sudo: $i incorrect password attempt" >&2; exit 1; }
fi
[ "$1" = -v ] && exit 0
exec "$@"
`,
  );
  chmodSync(join(bin, "sudo"), 0o755);
  writeFileSync(join(bin, "timeout"), '#!/bin/sh\nshift 3\nexec "$@"\n');
  chmodSync(join(bin, "timeout"), 0o755);
  const home = mkdtempSync(join(tmpdir(), "ssh-mcp-sudo-home-"));
  const login = (w: { cmd: string; stdin?: string }, needsPw = "") =>
    spawnSync("/bin/sh", ["-c", w.cmd], {
      input: w.stdin ?? "",
      encoding: "utf8",
      env: { PATH: `${bin}:${process.env.PATH}`, SHELL: "/bin/sh", HOME: home, FAKE_SUDO_PW: needsPw },
    });
  const cmd = `printf '%s|' "a b" 'it'"'"'s' "$((2+3))"; echo; exit 3`;

  it("包装脚本和 askpass 继承 xtrace 时都不向 stderr 写出密码", () => {
    const dir = mkdtempSync(join(tmpdir(), "ssh-mcp-xtrace-"));
    try {
      // 两段脚本都用会读取 SHELLOPTS 的 bash，即使本机的 sh 不是 bash 也能测到泄漏。
      symlinkSync("/bin/bash", join(dir, "sh"));
      writeFileSync(join(dir, "id"), "#!/bin/sh\necho 1000\n", { mode: 0o755 });
      writeFileSync(join(dir, "sudo"), `#!/bin/sh
set +x
p=$(env SHELLOPTS=xtrace /bin/bash "$SUDO_ASKPASS") || exit 1
[ "$p" = "$MCP_SUDO_PW" ] && echo authenticated\n`, { mode: 0o755 });
      const pw = "xtrace-test-secret";
      const wrapped = sudoWrap("true", undefined, pw);
      const r = spawnSync("/bin/bash", ["-c", wrapped.cmd], {
        input: wrapped.stdin, encoding: "utf8", env: { PATH: `${dir}:${process.env.PATH}`, HOME: home, SHELLOPTS: "xtrace" },
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toBe("authenticated\n");
      expect(r.stderr).not.toContain(pw);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("免密时不传 pswd 也能跑，命令和退出码原样传过去", () => {
    const r = login(sudoWrap(cmd));
    expect(r.stdout).toBe("a b|it's|5|\n");
    expect(r.status).toBe(3);
  });

  it("要密码而没传 pswd 时直接失败，提示传 pswd", () => {
    const r = login(sudoWrap("echo ran"), "s3cret");
    expect(r.stdout).toBe("");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("pass pswd");
  });

  it("密码只在标准输入里，不进命令行，命令里也看不到密码变量", () => {
    const w = sudoWrap(`echo "pw=\${MCP_SUDO_PW-unset}"`, undefined, "s3cret");
    expect(w.cmd).not.toContain("s3cret");
    expect(w.stdin).toBe("s3cret\n");
    const r = login(w, "s3cret");
    expect(r.stdout).toBe("pw=unset\n");
    expect(r.status).toBe(0);
  });

  it("命令收到的标准输入和不带 sudo 时相同", () => {
    const input = "line1\n'quoted' $HOME\nno newline at end";
    expect(login({ cmd: "cat", stdin: input }).stdout).toBe(input);
    expect(login(sudoWrap("cat", input), "").stdout).toBe(input);
    expect(login(sudoWrap("cat", input, "s3cret"), "s3cret").stdout).toBe(input);
    expect(login(sudoWrap("cat", input, "s3cret"), "").stdout).toBe(input);
  });

  it("密码错时 askpass 只给一次，sudo 不再接着试", () => {
    const r = login(sudoWrap("echo ran", "x", "wrong"), "s3cret");
    expect(r.stdout).toBe("");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("sudo: 1 incorrect password attempt");
  });

  it("跑完删掉临时的 askpass 目录", () => {
    login(sudoWrap("true", undefined, "s3cret"), "s3cret");
    login(sudoWrap("true", undefined, "wrong"), "s3cret");
    expect(readdirSync(home)).toEqual([]);
  });

  it("只免密个别命令时给专用标记", () => {
    expect(login(sudoWrap("true"), "partial").stderr).toContain(SUDO_SOME_NOPASSWD);
  });

  it("命令免密但 sudo -v 要密码时，传错密码也照常运行", () => {
    expect(login(sudoWrap("exit 3", undefined, "wrong"), "mixed").status).toBe(3);
  });

  it("验证未取密码就失败时只返回 sudo 原报错", () => {
    const r = login(sudoWrap("true", undefined, "pw"), "denied");
    expect(r.status).toBe(1);
    expect(r.stderr).toBe("sudo: denied\n");
  });

  it("只问一次或跳过验证也能标记密码错误，命令退出码不变", () => {
    for (const policy of ["once", "never"]) {
      const failed = login(sudoWrap("exit 3", undefined, "wrong"), policy);
      expect(failed.status).toBe(1);
      expect(failed.stderr.split("\n").filter((line) => line === SUDO_BAD_PW)).toHaveLength(1);
      expect(failed.stderr.match(/Sorry/g)).toHaveLength(1);
    }
    const ran = login(sudoWrap("exit 3", undefined, "s3cret"), "s3cret");
    expect(ran.status).toBe(3);
    expect(ran.stderr.split("\n")).not.toContain(SUDO_BAD_PW);
  });

  it("timeout 包在 sudo 里面，退出码照样传回", () => {
    const w = sudoWrap(remoteTimeoutWrap(cmd, 7), "", "s3cret");
    expect(w.cmd).toMatch(/sudo -A -H -- env -u MCP_SUDO_PW .* 'sh -c '\\''timeout -k 5/);
    const r = login(w, "s3cret");
    expect(r.stdout).toBe("a b|it's|5|\n");
    expect(r.status).toBe(3);
  });
});

describe("Gate", () => {
  it("最多放 max 个进入，按顺序唤醒排队者", async () => {
    const gate = new Gate(2);
    let inside = 0;
    let peak = 0;
    const order: number[] = [];
    await Promise.all(
      [0, 1, 2, 3, 4].map(async (i) => {
        await gate.enter();
        inside++;
        peak = Math.max(peak, inside);
        order.push(i);
        await new Promise((r) => setTimeout(r, 5));
        inside--;
        gate.leave();
      }),
    );
    expect(peak).toBe(2);
    expect(order).toEqual([0, 1, 2, 3, 4]);
  });
});
