import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import type { SshResult } from "./ssh.js";

export const DEFAULT_MAX_CHARS = 4000;

/** 把 `s` 截到 `max` 字符以内，保留开头和结尾，在行边界处切开。 */
export function truncate(s: string, max = DEFAULT_MAX_CHARS): string {
  if (s.length <= max) return s;
  const half = Math.floor(max / 2);
  let head = s.slice(0, half);
  let tail = s.slice(s.length - half);
  const lastNl = head.lastIndexOf("\n");
  if (lastNl > 0) head = head.slice(0, lastNl + 1);
  const firstNl = tail.indexOf("\n");
  if (firstNl >= 0 && firstNl < tail.length - 1) tail = tail.slice(firstNl + 1);
  if (s.codePointAt(head.length - 1)! > 0xffff) head = head.slice(0, -1);
  if (s.codePointAt(s.length - tail.length - 1)! > 0xffff) tail = tail.slice(1);
  const omitted = s.length - head.length - tail.length;
  return `${head}${head.endsWith("\n") ? "" : "\n"}...[中间省略 ${omitted} 字符]...\n${tail}`;
}

/** 只重新编码字符串，让打码能认出转义的字段名和网址，保留重复键和数字原文。 */
export function compactJson(s: string): string {
  const t = s.trim();
  if (!/^[[{]/.test(t)) return s;
  try {
    JSON.parse(t);
  } catch {
    return s;
  }
  let out = "", start = 0;
  for (let i = 0; i < t.length; i++) {
    if (t[i] !== '"' && t[i] > " ") continue;
    out += t.slice(start, i);
    if (t[i] === '"') {
      // 长字符串里转义太多时，用正则匹配整个字面量会爆栈。
      const begin = i++;
      while (t[i] !== '"') i += t[i] === "\\" ? 2 : 1;
      out += JSON.stringify(JSON.parse(t.slice(begin, i + 1)));
    }
    start = i + 1;
  }
  return out + t.slice(start) + "\n";
}

/**
 * 把 `budget` 个字符的额度分给几段长度已知的文本：放得进平均份额的文本全部保留，省下的额度让给
 * 更长的文本。
 */
export function allocate(lengths: number[], budget: number): number[] {
  const out = new Array<number>(lengths.length).fill(0);
  const order = lengths.map((len, i) => ({ len, i })).sort((a, b) => a.len - b.len);
  let left = budget;
  order.forEach(({ len, i }, k) => {
    out[i] = Math.min(len, Math.floor(left / (order.length - k)));
    left -= out[i];
  });
  return out;
}

export const REDACTED = "<redacted>";

/** 名字看得出是密钥的 `name: value` 或 `name=value`，JSON 写法也算。 */
const SECRET_FIELD_NAME =
  /(?:pass(?:wd|word|phrase)|(?<!by|com)pass(?!e[ds]|ing|enger|age|ive)|secret|token|api[_-]?key|private[_-]?key|access[_-]?key|auth[_-]?key|management[_-]?key|authorization)/i;
const SECRET_FIELD = /(?<![\w.-])[\w.-]+(?:\\*["'])?[^\S\r\n\u2028\u2029]*([:=])[^\S\r\n\u2028\u2029]*/g;
const AUTH_VALUE = /(?:\\*["'])?(?:Bearer|Basic)\b(?:[^\S\r\n\u2028\u2029]+([\w.~+/=-]{6,}))?/iy;
// JSON 里再套一层 JSON 时引号写成 \"，要找反斜杠一样多的那个收尾。引号没配对时，仍按无引号的值读到分隔符，不跨行找下一处引号。
const SECRET_VALUE = /(\\+["'])([^\r\n\u2028\u2029]*?)(?<!\\)\1|"((?:[^"\\\r\n\u2028\u2029]|\\.)*)"|'((?:[^'\\\r\n\u2028\u2029]|\\.)*)'|((?:\\*["'])?)([^\s"',;]+)/y;
const SYSTEM_ERROR = /(?:Permission denied|Operation not permitted|No such file or directory|Is a directory|Not a directory|File exists|Input\/output error|Read-only file system|Connection refused|Connection timed out)(?:[^\S\r\n\u2028\u2029]|\))*$/my;
/** 单凭格式就认得出的凭据。 */
const SECRET_SHAPES = [
  /\b(Bearer|Basic)[^\S\r\n\u2028\u2029]+[\w.~+/=-]{6,}/g,
  /\b(?:sk-[\w-]{16,}|ghp_\w{20,}|github_pat_\w{20,}|hskey-[\w-]{10,}|xox[abp]-[\w-]{10,}|AKIA[0-9A-Z]{16})/g,
];

/** 从 :// 回看协议名，JSON 里写成 :\/\/ 的也算。避免在长串点号上反复扫描，也保留 diff 行首的加减号。 */
function redactUrlCredentials(s: string): string {
  let out = "", start = 0;
  for (const { 0: mark, index: sep } of s.matchAll(/:\\*\/\\*\//g)) {
    let scheme = sep;
    while (scheme > 0 && /[a-zA-Z0-9+.-]/.test(s[scheme - 1])) scheme--;
    // grep 行号和 diff 颜色码也可能落在这段里，协议从单词边界上的字母开始。
    while (scheme < sep) {
      if (/[a-zA-Z]/.test(s[scheme]) && (scheme === 0 || !/\w/.test(s[scheme - 1]))) break;
      scheme++;
    }
    if (scheme === sep) continue;

    let colon = sep + mark.length;
    while (colon < s.length && !/[/\s:@]/.test(s[colon])) colon++;
    if (s[colon] !== ":") continue;
    let at = colon + 1;
    while (at < s.length && !/[@\s/]/.test(s[at])) at++;
    if (s[at] !== "@" || at - colon - 1 < 3) continue;
    out += s.slice(start, colon + 1) + REDACTED;
    start = at;
  }
  return out + s.slice(start);
}

/** 末尾的反斜杠属于后面的引号，没有配对的右括号属于外层 JSON，都不算进值里。 */
function unquotedValue(value: string): string {
  let length = value.length;
  while (value[length - 1] === "\\") length--;
  value = value.slice(0, length);
  if (!/[}\]]$/.test(value)) return value;
  const closing: string[] = [];
  let end = 0;
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (c === "{" || c === "[") closing.push(c === "{" ? "}" : "]");
    if (c === "}" || c === "]") {
      if (closing.at(-1) !== c) continue;
      closing.pop();
    }
    end = i + 1;
  }
  return value.slice(0, end);
}

/**
 * 把命令输出里的密钥值换成 REDACTED。像路径、变量引用或占位符的值，数字（如 token 计数），
 * 以及不到 6 个字符的值（如开关），都不打码。
 */
export function redact(s: string): string {
  let out = "", start = 0;
  // 普通字段只读到分隔符，否则 url=... 会吞掉查询参数里的 token=...。
  for (let field; (field = SECRET_FIELD.exec(s));) {
    if (!SECRET_FIELD_NAME.test(field[0])) continue;
    const offset = SECRET_FIELD.lastIndex;
    if (field[1] === ":" && field[0].includes('"') && (s[offset] === "[" || s[offset] === "{")) continue;
    // 小写的 basic、bearer 在正文里是普通单词，只有跟在字段名后面才当成凭据。
    AUTH_VALUE.lastIndex = offset;
    const auth = AUTH_VALUE.exec(s);
    if (auth) {
      if (auth[1]) {
        out += s.slice(start, AUTH_VALUE.lastIndex - auth[1].length) + REDACTED;
        start = AUTH_VALUE.lastIndex;
      }
      continue;
    }
    SYSTEM_ERROR.lastIndex = offset;
    if (field[1] === ":" && SYSTEM_ERROR.test(s)) continue;
    SECRET_VALUE.lastIndex = offset;
    const match = SECRET_VALUE.exec(s);
    if (!match) continue;
    const value = match[2] ?? match[3] ?? match[4] ?? unquotedValue(match[6]);
    if (value.length < 6 || /^[/${<]/.test(value) || /^(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)$/.test(value)) continue;
    SECRET_FIELD.lastIndex = SECRET_VALUE.lastIndex;
    const begin = offset + (match[1] ?? match[5] ?? '"').length;
    out += s.slice(start, begin) + REDACTED;
    start = begin + value.length;
  }
  out += s.slice(start);
  out = out.replace(SECRET_SHAPES[0], (_m, scheme: string) => `${scheme} ${REDACTED}`);
  out = out.replace(SECRET_SHAPES[1], REDACTED);
  return redactUrlCredentials(out);
}

const LOOKAHEAD = 512;

/** 先让打码规则看到截断点之后的内容。若仍然只拿到半个词，就不输出这个词。 */
export function redactLine(line: string, maxLineChars = 16384, partial = false): string {
  const limit = maxLineChars + LOOKAHEAD;
  const masked = redact(line.slice(0, limit));
  const truncated = line.length > maxLineChars || masked.length > maxLineChars;
  if (!truncated && !partial) return masked;
  let end = Math.min(masked.length, maxLineChars);
  const split = end < masked.length ? /\S/.test(masked[end]) : partial || line.length > limit;
  if (split) {
    while (end && /\S/.test(masked[end - 1])) end--;
  }
  return masked.slice(0, end).trimEnd() + (truncated ? " ...[行过长已截断]" : "");
}

/** 密钥和 UTF-8 字符都可能横跨两次读取，攒够一行再打码。 */
export function createLineRedactor(onLine: (line: string) => void | Promise<void>, maxLineChars = 16384): Writable {
  const decoder = new StringDecoder("utf8");
  let line = "";
  function flush() {
    const masked = redactLine(line.replace(/\r$/, ""), maxLineChars);
    line = "";
    return onLine(masked);
  }
  return new Writable({
    write(chunk, _encoding, done) {
      const data = decoder.write(chunk);
      let start = 0;
      function next() {
        while (start < data.length) {
          const end = data.indexOf("\n", start);
          const limit = start + maxLineChars + LOOKAHEAD + 2 - line.length;
          line += data.slice(start, Math.min(end < 0 ? data.length : end, limit));
          if (end < 0) break;
          start = end + 1;
          const pending = flush();
          if (pending instanceof Promise) {
            pending.then(next, done);
            return;
          }
        }
        done();
      }
      next();
    },
    final(done) {
      line += decoder.end();
      const pending = line ? flush() : undefined;
      if (pending instanceof Promise) pending.then(() => done(), done);
      else done();
    },
  });
}

export function text(t: string, isError = false): CallToolResult {
  return isError ? { content: [{ type: "text", text: t }], isError } : { content: [{ type: "text", text: t }] };
}

/** 在 text() 生成的结果前面加一行。 */
export function withHeader(head: string, r: CallToolResult): CallToolResult {
  const body = r.content[0]?.type === "text" ? r.content[0].text : "";
  return text(`${head}\n${body}`, r.isError === true);
}

/** 返回 `exit=N`；命令不是自己退出的，就说明是什么让它停下的。 */
function status(r: SshResult): string {
  // 实际等待的时间可能明显超过上限：主机发 KILL 前有宽限，本机 ssh 也有自己的宽限。
  const ran = `${((r.durationMs ?? r.timeoutS * 1000) / 1000).toFixed(1)}s`;
  if (r.remoteTimedOut) {
    return `超时：命令运行 ${ran} 后被主机停止（上限 ${r.timeoutS}s，exit=${r.code}），以下是停止前的输出`;
  }
  if (r.cancelled) return "客户端取消了调用";
  if (r.timedOut) {
    return `超时：等了 ${ran} 后本机断开了 ssh（上限 ${r.timeoutS}s），命令可能还在主机上运行`;
  }
  if (r.code === 255) return "exit=255（ssh 连接出错，或者命令自己返回 255）";
  return `exit=${r.code}`;
}

function failed(r: SshResult): boolean {
  return r.timedOut || !!r.remoteTimedOut || r.code === 255 || r.code === null;
}

/** 依次是状态行、标准输出、标准错误（有内容才加），各自按自己的上限截断。 */
function body(r: SshResult, stdout: string, stderr: string, outCap: number, errCap: number): string[] {
  const lines = [status(r)];
  const o = truncate(stdout, outCap);
  const e = truncate(stderr, errCap);
  if (o) lines.push(o.replace(/\n$/, ""));
  if (e.trim()) lines.push("[stderr]", e.replace(/\n$/, ""));
  if (r.omitted) {
    lines.push(`[输出太大，中间有一段没有收下：标准输出 ${r.omitted.stdout} 字节，标准错误 ${r.omitted.stderr} 字节]`);
  }
  return lines;
}

function clean(s: string, mask: boolean, json = false): string {
  const t = json ? compactJson(s) : s;
  return mask ? redact(t) : t;
}

/** 先是 `exit=N` 行，再是标准输出和标准错误（有内容才加）；输出会经过 JSON 压缩、打码和截断。 */
export function formatResult(r: SshResult, maxChars = DEFAULT_MAX_CHARS, mask = true): CallToolResult {
  return text(body(r, clean(r.stdout, mask, true), clean(r.stderr, mask), maxChars, maxChars).join("\n"), failed(r));
}

/**
 * 每个结果一段，段首是 `== label exit=N`。各段共用每路 maxChars 的额度，一段输出很长时也挤不掉
 * 短的段。
 */
export function formatSections(
  sections: { label: string; result: SshResult }[],
  maxChars = DEFAULT_MAX_CHARS,
  mask = true,
): CallToolResult {
  const outs = sections.map((s) => clean(s.result.stdout, mask, true));
  const errs = sections.map((s) => (s.result.stderr.trim() ? clean(s.result.stderr, mask) : ""));
  const outCaps = allocate(outs.map((o) => o.length), maxChars);
  const errCaps = allocate(errs.map((e) => e.length), maxChars);
  const blocks = sections.map((s, i) => {
    const [head, ...rest] = body(s.result, outs[i], errs[i], outCaps[i], errCaps[i]);
    return [`== ${s.label} ${head}`, ...rest].join("\n");
  });
  return text(blocks.join("\n"), sections.some((s) => failed(s.result)));
}
