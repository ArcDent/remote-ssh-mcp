import { once } from "node:events";
import { describe, expect, it } from "vitest";
import { allocate, compactJson, createLineRedactor, formatResult, formatSections, redact, truncate } from "../src/output.js";

const lines = (n: number) => Array.from({ length: n }, (_, i) => `${i + 1}`).join("\n") + "\n";

describe("truncate", () => {
  it("首尾切点都不拆开代理对，省略数计入收回的两半", () => {
    expect(truncate("a𠮷中𠮷b", 4)).toBe("a\n...[中间省略 5 字符]...\nb");
  });

  it("短输出原样返回", () => {
    expect(truncate("abc\n", 10)).toBe("abc\n");
  });

  it("在上限内保留完整的首尾行，并写明省略了多少", () => {
    const s = lines(200000);
    const t = truncate(s, 8000);
    const body = t.replace(/\.\.\.\[中间省略 \d+ 字符\]\.\.\.\n/, "");
    expect(body.length).toBeLessThanOrEqual(8000);
    expect(t.startsWith("1\n2\n")).toBe(true);
    expect(t.endsWith("199999\n200000\n")).toBe(true);
    const omitted = Number(/中间省略 (\d+) 字符/.exec(t)![1]);
    expect(omitted + body.length).toBe(s.length);
  });
});

describe("compactJson", () => {
  it("原样保留大整数、指数和重复键，只重新编码字符串里的转义", () => {
    const s = String.raw`{ "n": 9007199254740993, "n": 1.00e+10, "s": "a\" b\\ c\u0020" }`;
    expect(compactJson(s)).toBe(String.raw`{"n":9007199254740993,"n":1.00e+10,"s":"a\" b\\ c "}` + "\n");
  });

  it("一秒内压完 8 MiB 的 JSON", () => {
    const row = String.raw` { "url": "https:\/\/example.invalid\/path", "n": 1.00e+2 },`;
    const count = Math.floor((8 * 1024 * 1024 - 3) / row.length);
    const input = `[${row.repeat(count)}0]`;
    const start = performance.now();
    const compact = compactJson(input);
    expect(performance.now() - start).toBeLessThan(1000);
    const expected = '{"url":"https://example.invalid/path","n":1.00e+2},';
    expect(compact === `[${expected.repeat(count)}0]\n`).toBe(true);
  });

  it("把 JSON 文档压成一行", () => {
    expect(compactJson('{"a": 1,  "b": [1, 2]}\n')).toBe('{"a":1,"b":[1,2]}\n');
    expect(compactJson('[\n  {"x": "y z"}\n]')).toBe('[{"x":"y z"}]\n');
  });

  it("非 JSON 和混合输出原样不动", () => {
    for (const s of ["hello\n", '{"a":1}\nextra\n', "[not json", "42\n"]) expect(compactJson(s)).toBe(s);
  });
});

describe("formatResult", () => {
  it("打码 JSON 转义的 URL 密码和字段名对应的密码，保留地址和普通字段", () => {
    const stdout = String.raw`{"url":"https:\/\/user:sample123@example.invalid\/path","pass\u0077ord":"sample123","name":"sample123"}`;
    const r = formatResult({ code: 0, stdout, stderr: "", timedOut: false, timeoutS: 60 });
    expect(r.content[0].text).toBe('exit=0\n{"url":"https://user:<redacted>@example.invalid/path","password":"<redacted>","name":"sample123"}');
  });

  it("显示退出码、标准输出，标准错误有内容时才显示", () => {
    const r = formatResult({ code: 0, stdout: "ok\n", stderr: "", timedOut: false, timeoutS: 60 });
    expect(r.content).toEqual([{ type: "text", text: "exit=0\nok" }]);
    expect(r.isError).toBeUndefined();
    const e = formatResult({ code: 2, stdout: "", stderr: "boom\n", timedOut: false, timeoutS: 60 });
    expect(e.content[0]).toEqual({ type: "text", text: "exit=2\n[stderr]\nboom" });
  });

  it("输出没有收全时写明少了多少，max_chars 再小也看得到", () => {
    const r = formatResult({
      code: 0, stdout: "a\n".repeat(500), stderr: "", omitted: { stdout: 1234, stderr: 0 }, timedOut: false, timeoutS: 60,
    }, 200);
    expect(r.content[0]).toMatchObject({ text: expect.stringMatching(/标准输出 1234 字节，标准错误 0 字节\]$/) });
  });

  it("主机停止命令时报告超时，并带上已有的输出", () => {
    const r = formatResult({
      code: 124, stdout: "started\n", stderr: "", timedOut: false, timeoutS: 5, remoteTimedOut: true, durationMs: 5230,
    });
    expect(r.isError).toBe(true);
    expect(r.content[0]).toEqual({
      type: "text",
      text: "超时：命令运行 5.2s 后被主机停止（上限 5s，exit=124），以下是停止前的输出\nstarted",
    });
  });

  it("报告调用被取消", () => {
    const r = formatResult({ code: null, stdout: "", stderr: "", timedOut: false, timeoutS: 60, cancelled: true });
    expect(r.isError).toBe(true);
    expect(r.content[0]).toEqual({ type: "text", text: "客户端取消了调用" });
  });

  it("超时和 ssh 错误标为出错", () => {
    const t = formatResult({ code: null, stdout: "", stderr: "", timedOut: true, timeoutS: 4, durationMs: 14360 });
    expect(t.isError).toBe(true);
    expect(t.content[0]).toMatchObject({
      text: expect.stringMatching(/^超时：等了 14\.4s 后本机断开了 ssh（上限 4s），命令可能还在主机上运行/),
    });
    const r = formatResult({ code: 255, stdout: "", stderr: "Connection refused\n", timedOut: false, timeoutS: 60 });
    expect(r.isError).toBe(true);
    expect(r.content[0]).toMatchObject({ text: expect.stringContaining("ssh 连接出错，或者命令自己返回 255") });
  });
});

describe("allocate", () => {
  it("短文本拿足所需，剩下的给长文本", () => {
    expect(allocate([100, 10000], 4000)).toEqual([100, 3900]);
    expect(allocate([5000, 50, 5000], 4000)).toEqual([1975, 50, 1975]);
    expect(allocate([10, 20], 4000)).toEqual([10, 20]);
  });
});

describe("formatSections", () => {
  const res = (stdout: string, code = 0) => ({ code, stdout, stderr: "", timedOut: false, timeoutS: 60 });

  it("每段标上标签和退出码", () => {
    const r = formatSections([{ label: "a", result: res("x\n") }, { label: "b", result: res("", 3) }]);
    expect(r.content[0]).toEqual({ type: "text", text: "== a exit=0\nx\n== b exit=3" });
    expect(r.isError).toBeUndefined();
  });

  it("各段共用 max_chars，短段挨着长段也能保持完整", () => {
    const short = "s".repeat(99) + "\n";
    const long = lines(3000);
    const t = String(formatSections([{ label: "short", result: res(short) }, { label: "long", result: res(long) }], 4000).content[0].text);
    expect(t).toContain(short);
    const longBody = t.slice(t.indexOf("== long exit=0\n") + "== long exit=0\n".length).replace(/\.\.\.\[中间省略 \d+ 字符\]\.\.\.\n/, "");
    expect(longBody.length).toBeLessThanOrEqual(3900);
    expect(longBody.length).toBeGreaterThan(3800);
  });

  it("任一段在 ssh 层面失败时整体标为出错", () => {
    const r = formatSections([{ label: "a", result: res("") }, { label: "b", result: { ...res(""), code: 255 } }]);
    expect(r.isError).toBe(true);
  });
});

describe("createLineRedactor", () => {
  it("拼回跨块的 UTF-8 和密钥，完整行立即输出，末尾残片在结束时打码", () => {
    const got: string[] = [];
    const stream = createLineRedactor((line) => { got.push(line); });
    const data = Buffer.from("日志 token=" + "a".repeat(8) + "\r\n\nBearer abcdefgh");
    stream.write(data.subarray(0, 1));
    stream.write(data.subarray(1, 16));
    expect(got).toEqual([]);
    stream.write(data.subarray(16));
    expect(got).toEqual(["日志 token=<redacted>", ""]);
    stream.end();
    expect(got).toEqual(["日志 token=<redacted>", "", "Bearer <redacted>"]);
  });

  it("超长行只打码并输出前缀，丢掉余下内容，刚好到上限的 CRLF 行不截断", () => {
    const got: string[] = [];
    const stream = createLineRedactor((line) => { got.push(line); }, 16);
    stream.write("token=" + "a".repeat(6) + " ");
    stream.write("x".repeat(100_000));
    stream.write("tail\nabcdefghijklmnop\r");
    stream.end("\n0123456789012界 🌍");
    expect(got).toEqual([
      "token=<redacted> ...[行过长已截断]", "abcdefghijklmnop", "0123456789012界 ...[行过长已截断]",
    ]);
  });

  it("凭据横跨截断点时不泄漏残片，也不输出半个打码标记", () => {
    const got: string[] = [];
    const stream = createLineRedactor((line) => { got.push(line); }, 15);
    stream.write("url https://u:" + "SecretPass123@h\nfield token=" + "abcdefghijkl\n");
    stream.write("key ghp_" + "a".repeat(24) + "\n");
    stream.end("long https://u:" + "x".repeat(600) + "@h");
    expect(got).toEqual(["url", "field", "key <redacted>", "long"].map((s) => `${s} ...[行过长已截断]`));
  });

  it("逐行等异步接收完成，末尾残片交付后才结束", async () => {
    const got: string[] = [];
    let resume: () => void;
    const stream = createLineRedactor((s) => new Promise<void>((resolve) => {
      got.push(s);
      resume = resolve;
    }));
    const done = once(stream, "finish");
    stream.end("one\ntwo\ntail");
    for (const [i, s] of ["one", "two", "tail"].entries()) {
      expect(got).toHaveLength(i + 1);
      expect(got[i]).toBe(s);
      expect(stream.writableFinished).toBe(false);
      resume!();
      await Promise.resolve();
    }
    await done;
  });
});

describe("redact", () => {
  it.each([
    ['PASSWORD_CMD="/usr/bin/helper --token=sample123"', 'PASSWORD_CMD="/usr/bin/helper --token=<redacted>"'],
    ['{"tokens":[1.00e+2,0],"secret":{"password":"sample123"}}', '{"tokens":[1.00e+2,0],"secret":{"password":"<redacted>"}}'],
    ["token=[abcdef123 note=sample123", "token=<redacted> note=sample123"],
    [String.raw`{"password":"ab \"cd,ef;gh","ok":1}`, '{"password":"<redacted>","ok":1}'],
    [String.raw`token='abc\' de;f'`, "token='<redacted>'"],
    ['token="abcdef extra', 'token="<redacted> extra'],
    ['token="123456 789"', 'token="<redacted>"'],
    ["token=abcdef[gh]}]", "token=<redacted>}]"],
    ["Authorization: bEaReR abcdefgh\nbasic configuration", "Authorization: bEaReR <redacted>\nbasic configuration"],
    ["redis://:samplePW@host/0", "redis://:<redacted>@host/0"],
    ['password: "Permission denied"', 'password: "<redacted>"'],
    ["password=Permission denied", "password=<redacted> denied"],
    ["password: Connection refused here", "password: <redacted> refused here"],
  ])("按字段值边界打码：%s", (input, masked) => expect(redact(input)).toBe(masked));

  it("只把独立的 pass 和完整密码字段当作密码，保留测试结果和普通单词", () => {
    const fields = (value: string) => JSON.stringify({
      pass: value, db_pass: value, PASS: value, passphrase: value, password: value, passwd: value,
      passed: "3 of 4 tests", bypass: "sample123", passing: "sample123", passenger: "sample123",
    });
    expect(redact(fields("sample123"))).toBe(fields("<redacted>"));
  });

  it("名字前面带 by、com 的完整密码字段也打码", () => {
    expect(redact('standbyPassword=sample123 {"comPasswd":"sample123"}')).toBe('standbyPassword=<redacted> {"comPasswd":"<redacted>"}');
    expect(redact("compass=northwest bypass=enabled-now")).toBe("compass=northwest bypass=enabled-now");
  });

  it.each([1, 3])("JSON 里再套 JSON，引号前有 %i 个反斜杠时照样打码", (n) => {
    const q = `${"\\".repeat(n)}"`;
    const nested = (v: string) => `INFO {${q}password${q}:${q}${v}${q},${q}user${q}:${q}bob${q},${q}cmd${q}:${q}x --token=${v}${q}}`;
    expect(redact(nested("sample123"))).toBe(nested("<redacted>"));
    expect(redact(`${q}password${q}:${q}ab${"\\".repeat(2 * n + 1)}"cd${q}`)).toBe(`${q}password${q}:${q}<redacted>${q}`);
    expect(redact(`${q}password${q}:${q}sample123`)).toBe(`${q}password${q}:${q}<redacted>`);
  });

  it("网址里的斜杠写成 \\/ 时也遮住密码", () => {
    expect(redact(String.raw`{"url":"https:\/\/user:sample123@example.invalid\/path"} https:\/\/example.invalid\/a:b@c`))
      .toBe(String.raw`{"url":"https:\/\/user:<redacted>@example.invalid\/path"} https:\/\/example.invalid\/a:b@c`);
  });

  it("不把数字、布尔值、空值后的 JSON 括号算进字段值", () => {
    const s = '{"total_tokens":123456}\n[{"token":-1.23e+8},{"token":false},{"token":true},{"token":null}]';
    expect(redact(s)).toBe(s);
  });

  it("保留冒号后直到行尾的系统报错", () => {
    const s = [
      "Permission denied", "Operation not permitted", "No such file or directory", "Is a directory", "Not a directory",
      "File exists", "Input/output error", "Read-only file system", "Connection refused", "Connection timed out",
    ].map((msg) => `(open /etc/passwd: ${msg})  `).join("\n");
    expect(redact(s)).toBe(s);
  });

  it.each(["\u3000", "\u00a0", "\u202f"])("字段和认证凭据接受同行 Unicode 空白 %j", (space) => {
    expect(redact(`password:${space}secret123`)).toBe(`password:${space}<redacted>`);
    expect(redact(`token${space}=abcdef1234`)).toBe(`token${space}=<redacted>`);
    expect(redact(`Bearer${space}abcdef1234`)).toBe("Bearer <redacted>");
    expect(redact(`Basic${space}abcdef1234`)).toBe("Basic <redacted>");
  });

  it.each(["\r", "\u2028", "\u2029"])("字段和认证凭据不跨过换行符 %j", (nl) => {
    const input = `## Password:${nl}NB_END\ntoken${nl}= abcdefgh\n## Basic${nl}NB_END\nBearer${nl}abcdefgh`;
    expect(redact(input)).toBe(input);
  });

  it.each(["## Password:\nNB_END", "token =\n\nNB_END", "secrets:\n  database:", "token\n= abcdefgh"])(
    "密钥字段只匹配同行的值，不吞掉下一行：%j", (input) => {
      expect(redact(input)).toBe(input);
    },
  );

  it.each([["0123456789abcdef", 32], ["token", 64], ["tag.", 64], ["://", 64], ["token=Bearer:", 64]] as const)(
    "重复 %s 到 %i KiB 时打码不反复扫描同一段", (pattern, size) => {
      const input = pattern.repeat(Math.ceil(size * 1024 / pattern.length)).slice(0, size * 1024);
      const start = performance.now();
      const result = redact(input);
      const elapsed = performance.now() - start;
      expect(result).toBe(input);
      expect(elapsed).toBeLessThan(50);
    },
  );

  it("保留 diff 行首符号，隐藏复合协议和普通 URL 中的密码", () => {
    const prefixes = ["+https", "-https", ".https", "git+ssh", "https"];
    const urls = (password: string) => prefixes.map((p) => `${p}://user:${password}@github.com/org/repo.git`).join("\n");
    expect(redact(urls("secret123"))).toBe(urls("<redacted>"));
  });

  it.each(["2-", "\x1b[32m+"])("保留 grep 行号或 git diff 颜色前缀 %j，隐藏 URL 密码", (prefix) => {
    expect(redact(`${prefix}https://user:pass@host`)).toBe(`${prefix}https://user:<redacted>@host`);
  });

  it("协议不能紧跟单词字符，两个字符的密码不打码", () => {
    const input = "foo_https://user:" + "abcdef@host 123abc://user:abcdef@host -https://u:ab@h";
    expect(redact(input)).toBe(input);
  });

  it.each([
    ["url=https://u:p@h", "url=https://u:p@h"],
    ["url=https://u:example@h", "url=https://u:<redacted>@h"],
    ['url="https://u:example@h"', 'url="https://u:<redacted>@h"'],
    ["'git+ssh://u:example@h/path'", "'git+ssh://u:<redacted>@h/path'"],
    ["url=https://host/?token=" + "abcdef", "url=https://host/?token=<redacted>"],
  ])("URL 只隐藏符合原有规则的凭据：%s", (input, expected) => {
    expect(redact(input)).toBe(expected);
  });

  it("Basic 和 Bearer 只打码同一行里的凭据，不吞掉下一行的帧标记", () => {
    const lines = "## Basic\nNB_END\nBearer\nabcdefgh";
    expect(redact(lines)).toBe(lines);
    expect(redact("Basic dXNlcjpwYXNz\nBearer abcdefgh")).toBe("Basic <redacted>\nBearer <redacted>");
  });

  it.each([
    ["password=hunter2xyz", "password=<redacted>"],
    ["api_key: sk-abcdefghijklmnop", "api_key: <redacted>"],
    ["Authorization: Bearer abcdefghijkl", "Authorization: Bearer <redacted>"],
    ['{"password":"abc123xyz","user":"root"}', '{"password":"<redacted>","user":"root"}'],
    ["management-key: s3cr3tvalue", "management-key: <redacted>"],
    ["export GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuv", "export GITHUB_TOKEN=<redacted>"],
    ["tailscale up --authkey hskey-auth-abcdef123456", "tailscale up --authkey <redacted>"],
    ["proxy http://user:pa55word@10.0.0.1:8080", "proxy http://user:<redacted>@10.0.0.1:8080"],
  ])("打码 %s", (input, masked) => {
    expect(redact(input)).toBe(masked);
  });

  it.each([
    "key_file: /etc/ssl/x.key",
    "token_count: 12",
    '"total_tokens": 123456',
    "secret: false",
    "password: $DB_PASS",
    "PasswordAuthentication no",
    "password=<redacted>",
  ])("不打码 %s", (input) => {
    expect(redact(input)).toBe(input);
  });

  it("格式化结果默认打码，也可以关掉", () => {
    const r = { code: 0, stdout: "token=abcdef123456\n", stderr: "", timedOut: false, timeoutS: 60 };
    expect(formatResult(r).content[0]).toMatchObject({ text: "exit=0\ntoken=<redacted>" });
    expect(formatResult(r, 4000, false).content[0]).toMatchObject({ text: "exit=0\ntoken=abcdef123456" });
  });
});
