import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { aliasesAt, assertHost, endpoint, planAliasPort } from "../hosts.js";
import { redact, text } from "../output.js";
import { connArgs, runSsh } from "../ssh.js";
import { hostArg, runRaw, sh, shQuote, sudoArgs, type ToolExtra, type ToolFilter } from "./common.js";
import { BACKUP_FN } from "./files.js";
import { CHECK_NFT, LOAD_TABLE, TABLE_OF, TRUNCATED_CONFIG } from "./firewall.js";
import { canLogin, checkFile, guardedChange, reason, ROOT, type Access } from "./guarded.js";

// 用等长空白遮住注释和字符串，改写时仍按原文的位置截取。
const mask = (text: string) => text.replace(/#[^\r\n]*|"(?:\\.|[^"\\])*"/g, (s) => " ".repeat(s.length));
function* rules(code: string) {
  const others = new Set<string>(), blocks: boolean[] = [];
  let chain = "", start = 0, depth = 0, inFilter = true;
  for (const { 0: sep, index: end } of code.matchAll(/[{}]|;[ \t]*(?:\r?\n|$)|;|\r?\n|$/g)) {
    if (sep === "}" && depth) { depth--; continue; }
    if (depth) { if (sep === "{") depth++; continue; }
    const body = code.slice(start, end);
    const [kind, family, table, name] = body.trim().replace(/^(?:add|insert)\s+/, "").split(/\s+/, 4);
    const target = family === "inet" && table === "filter";
    if (sep === "{") {
      if (!["table", "chain", "set", "map"].includes(kind)) { depth++; continue; }
      blocks.push(inFilter);
      if (kind === "table" || name) inFilter = target;
      chain = kind === "chain" ? name ?? family : "";
    } else {
      if (kind === "rule" ? target : inFilter) {
        const current = kind === "rule" ? name : chain;
        const hook = /\bhook\s+(\w+)/.exec(body);
        if (hook && hook[1] !== "input") others.add(current);
        if (!others.has(current) && /\bdport\b/.test(body)) yield { start, end, body, sep };
      }
      if (sep === "}") { chain = ""; inFilter = blocks.pop() ?? true; }
    }
    start = end + sep.length;
  }
}

function covers(value: string, port: number) {
  const [lo, hi = lo] = value.trim().replace(/^ssh$/, "22").split(/[:-]/).map(Number);
  return lo <= port && port <= hi;
}

function moveNft(text: string, from: number, to: number[]) {
  const code = mask(text);
  let hasTable = /\btable\s+inet\s+filter(?=\s|[;{]|$)/.test(code);
  let after = "", cursor = 0, count = 0;
  for (const { start, end, body, sep } of rules(code)) {
    hasTable = true;
    if (!(to.length ? /(?:^|\s)(?:accept|drop|reject)(?=\s|$)/ : /(?:^|\s)accept(?=\s|$)/).test(body)) continue;
    const m = /\btcp\s+dport\s+(?:\{([^{}]*)\}|(\d+|ssh)(?=\s|$)(?!\s*-))/.exec(body);
    if (!m) continue;
    const list = m[1] ?? m[2], members = [...list.matchAll(/[^,\s][^,]*/g)];
    const i = members.findIndex(([s]) => (s.trim() === "ssh" ? 22 : Number(s)) === from);
    if (i < 0) continue;
    const word = members[i][0].trim(), base = start + m.index + m[0].indexOf(list);
    let a = base + members[i].index, b = a + word.length, replace = "";
    if (to.length) {
      const ports = to.filter((p) => p === from || !members.some(([s]) => covers(s, p)));
      if (ports.length === 1 && ports[0] === from) continue;
      const comma = /,[ \t]*/.exec(text.slice(base, base + list.length))?.[0] ?? ", ";
      replace = ports.map((p) => p === from ? word : p).join(comma);
      if (m[2]) replace = `{ ${replace} }`;
    } else if (members.length === 1) {
      a = sep === ";" ? start + body.search(/\S/) : start;
      b = sep === "}" ? start + text.slice(start, end).trimEnd().length : end + sep.length;
      if (sep === ";") b += /^[ \t]*/.exec(text.slice(b))![0].length;
      if (start && text[start - 1] !== "\n" && sep.endsWith("\n")) b -= sep.endsWith("\r\n") ? 2 : 1;
    } else {
      if (members[i + 1]) b = base + members[i + 1].index;
      else a = base + list.lastIndexOf(",", members[i].index);
      const cut = text.slice(a, b);
      if (cut.includes("#")) replace = cut.replace(/#[^\r\n]*|ssh|\d+|,/g, (s) => s.startsWith("#") ? s : "");
    }
    after += text.slice(cursor, a) + replace;
    cursor = b;
    count++;
  }
  return { after: after + text.slice(cursor), count, hasTable };
}

/** 只核对 nft 展开变量、规整过的表，不猜文件里的变量值。 */
export function portRules(table: string, port: number, except?: number) {
  const code = mask(table);
  const sets = new Map<string, string>(), found: string[] = [];
  for (const m of code.matchAll(/\b(?:set|map)\s+([\w.-]+)\s*\{[^{}]*\belements\s*=\s*\{([^}]*)\}/g)) sets.set(m[1], m[2]);
  for (const { start, end, body } of rules(code)) {
    const m = /\b(tcp|th)\s+dport\s+(?:vmap\s+)?(?:@([\w.-]+)|\{([^}]*)\}|(\d+(?:-\d+)?))/.exec(body);
    if (!m) continue;
    const proto = /\b(?:l4proto|ip protocol|ip6 nexthdr)\s+(\{[^}]*\}|\w+)/.exec(body);
    if (m[1] === "th" && proto && !/\b(?:tcp|6)\b/.test(proto[1])) continue;
    const list = m[2] ? sets.get(m[2]) : m[3] ?? m[4];
    const items = list?.split(",").map((s) => s.split(":"));
    const match = (p: number) => items?.find(([key]) => covers(key, p));
    const old = match(port), next = except && match(except);
    // vmap 中两个端口都出现也不够，动作必须相同。
    if (old && (!next || old[1]?.trim() !== next[1]?.trim())) found.push(table.slice(start, end).trim());
  }
  return found;
}

export function movePort(kind: "sshd" | "nft", text: string, from: number, to: number[]): string {
  if (kind === "nft") return moveNft(text, from, to).after;
  return text.replace(/^([^\r\n]*)(\r?\n|$)/gm, (line, body: string, eol: string) => {
    const m = /^(\s*Port[\s=]+)(\d+)\s*$/i.exec(body.split("#", 1)[0]);
    if (!m || Number(m[2]) !== from) return line;
    if (!to.length) return "";
    return to.map((p) => m[1] + p).join(eol || "\n") + line.slice(m[1].length + m[2].length);
  });
}

const NFT_FILE = "/etc/nftables.conf";
/** 隔开文件里的表和运行中的表；nft 列出的表不带注释，不会撞上。 */
const LIVE = "# 运行中的表";
const BAN_FILE = "/etc/fail2ban/jail.d/zz-mcp-ssh-port.local";
const banPorts = `if systemctl is-active --quiet fail2ban; then
  for i in 1 2 3 4 5; do fail2ban-client ping >/dev/null 2>&1 && break; sleep 1; done
  a=$(fail2ban-client get sshd actions 2>/dev/null | tail -1 | cut -d, -f1)
  ports=$(fail2ban-client get sshd action "$a" port 2>/dev/null) || ports=
  echo "fail2ban $ports"
fi`;

const guardedPorts = (lines: string[]) => lines.find((l) => /^fail2ban( |$)/.test(l))?.slice(9).trim();
export function newBanPorts(value: string, expected: number[], retire?: number) {
  const current = value.split(",").map((s) => s.trim().replace(/^ssh$/, "22"));
  const ports = new Set(current.filter((s) => s !== String(retire)));
  for (const p of expected) if (!current.some((s) => covers(s, p))) ports.add(String(p));
  const next = [...ports].join(",");
  return next === current.join(",") ? undefined : next;
}

function banStatus(lines: string[], expected: number[], port?: number) {
  const value = guardedPorts(lines);
  if (value === undefined) return "没在运行，没有改它的配置";
  if (!value) return "读不到它守着哪个端口，请检查";
  const missing = (port ? [port] : expected).filter((p) => !value.split(",").some((s) => covers(s, p)));
  return `现在守着 ${value}` + (missing.length ? `，没有${port ? "新" : ""}端口 ${missing.join("、")}，请检查 /etc/fail2ban 里 sshd 的 port` : "");
}

const readHost = `${ROOT}
set -e
if systemctl is-active --quiet mcp-undo.timer; then echo mcp-undo.timer; exit 0; fi
config=$(sshd -T)
printf '%s\\n' "$config" | awk 'tolower($1) == "port" {print "port", $2}'
if systemctl is-active --quiet ssh.socket; then echo ssh.socket; fi
${banPorts}
if command -v nft >/dev/null && nft list tables | grep -qx 'table inet filter'; then echo nft; fi
ss -Hltnp | awk '/"sshd"/ {sub(/^.*:/,"",$4); print "listen",$4}'
for p in /etc/ssh/sshd_config /etc/ssh/sshd_config.d/*.conf ${NFT_FILE} ${BAN_FILE}; do
  [ -f "$p" ] || continue
  printf '%s ' "$p"; base64 -w0 < "$p"; echo
done`;

type Changes = Map<string, { before?: string; after: string }>;
async function changeHost(host: string, access: Access, changes: Changes,
  expected: number[], retire: number | undefined, verify: () => Promise<string | null>) {
  const nft = changes.has(NFT_FILE), ban = changes.has(BAN_FILE);
  const prepare = ["sshd -t || { echo '现有配置未通过 sshd -t，请先修复。' >&2; exit 1; }", BACKUP_FN];
  const apply: string[] = [], undo: string[] = [], stdin: string[] = [];
  for (const [path, { before, after }] of changes) {
    const p = shQuote(path), i = apply.length;
    prepare.push(checkFile(path, before));
    if (before === undefined) undo.push(`rm -f ${p}`);
    else {
      prepare.push(`bk ${p} ssh-port >/dev/null; cp -p ${p} "$d/old${i}"`);
      undo.push(`cp -p "$d/old${i}" ${p}`);
    }
    stdin.push(Buffer.from(after).toString("base64"));
    prepare.push(`IFS= read -r data; printf '%s' "$data" | base64 -d > "$d/new${i}"`);
    if (path === NFT_FILE) prepare.push(CHECK_NFT, `if [ -e "$d/live" ]; then candidate "$d/new${i}"; fi`);
    apply.push(`cat "$d/new${i}" > ${p}`);
  }
  // 只重载 fail2ban 会让已有封禁规则继续守旧端口。
  if (ban) prepare.push('if systemctl is-active --quiet fail2ban; then touch "$d/ban"; fi');
  const reload = (table: string) => `sshd -t
${nft ? `${LOAD_TABLE}\nif [ -e "$d/live" ]; then load_table "$d/${table}"; fi` : ""}
if systemctl is-active --quiet ssh; then systemctl reload ssh; else systemctl reload sshd; fi
${ban ? 'if [ -e "$d/ban" ]; then systemctl restart fail2ban; fi' : ""}`;
  // 端口被别的程序占着时 sshd -t 和 reload 也都成功，所以要看监听；reload 只发信号，sshd 要过一会儿才重新监听。
  const listen = `for attempt in 1 2 3 4 5; do
  ss -Hltnp > "$d/listen"
  err=
  for port in ${expected.map((p) => shQuote(String(p))).join(" ")}; do
    awk -v p="$port" '$4 ~ ":" p "$" {seen=1; if (!/"sshd"/) bad=1} END {exit !seen || bad}' "$d/listen" || {
      err="端口 $port 没有由 sshd 监听，请检查端口占用和 sshd 配置。"; break;
    }
  done
  ${retire ? `if awk -v p=${shQuote(String(retire))} '$4 ~ ":" p "$" {found=1} END {exit !found}' "$d/listen"; then
    err='旧端口仍在监听，请检查 sshd 配置。'; fi` : ""}
  [ -n "$err" ] || break
  [ "$attempt" != 5 ] || { echo "$err" >&2; exit 1; }
  sleep 1
done`;
  return guardedChange(host, {
    prepare: prepare.join("\n"), stdin: stdin.join("\n") + "\n", verify,
    apply: [...apply, reload("candidate"), listen].join("\n"), undo: [...undo, reload("running")].join("\n"),
    commit: `echo "$HOME/ops-backups/$(date +%Y%m%d)-ssh-port/"\n${banPorts}`,
  }, access);
}

const dropIn = "/etc/ssh/sshd_config.d/11-port-high.conf";
function writeConfig(file: string, content: string) {
  const tmp = `${file}.${randomUUID()}`;
  try {
    writeFileSync(tmp, content, { flag: "wx", mode: 0o600 });
    chmodSync(tmp, statSync(file).mode);
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

const number = z.number().int().min(1).max(65535).optional();
const inputSchema = { host: hostArg, port: number.describe("要加的新端口"), retire: number.describe("要关掉的旧端口"), ...sudoArgs };
export function registerSshPort(server: McpServer, on: ToolFilter) {
  if (on("ssh_port")) server.registerTool("ssh_port", {
    description: "换 Linux 主机的 SSH 端口，分两次调用。先传 port：sshd、防火墙、fail2ban 加上新端口，登录成功后把本机 ~/.ssh/config 改过去，旧端口仍开着。其他客户端都换好后再传 retire 关掉旧端口。要换回去就再传一次 port，填原来的端口。登录不上自动还原。有云防火墙的要用户先放行新端口。sudo、pswd 同 exec。",
    inputSchema,
  }, (args, extra) => sshPort(args, extra));
}

export async function sshPort({ host, port, retire, sudo, pswd }: z.infer<z.ZodObject<typeof inputSchema>>,
  extra?: ToolExtra, configPath?: string, home = homedir()) {
  const refuse = (msg: string) => text(`${redact(msg)}主机没有改动。`, true);
  if ((port === undefined) === (retire === undefined)) return refuse("port 和 retire 必须且只能传一个。要换回原来的端口也分两次：先传 port，再传 retire。");
  let hostname: string, old: number, aliases: string[];
  try {
    assertHost(host, configPath);
    const at = endpoint(host, configPath);
    ({ hostname, port: old } = at);
    if (port === old) return text(`${host} 现在用的就是端口 ${port}，没有改动。`);
    aliases = aliasesAt({ ...at, port: retire ?? old }, configPath);
    if (retire && aliases.length) return refuse(`这些别名还在用 ${retire}：${aliases.join("、")}。请先传 port，把它们换到要留下的端口。`);
    if (port) planAliasPort(aliases, port, configPath);
  } catch (e) { return refuse(`请检查本机 ssh config。${(e as Error).message}`); }

  const access = { sudo, pswd, extra };
  const r = await runRaw(host, sh(readHost), access);
  if (r.omitted?.stdout) return text(TRUNCATED_CONFIG, true);
  if (r.code !== 0) return refuse(`读不到主机配置，请检查 sshd 和权限。${r.stderr}`);
  const lines = r.stdout.split("\n");
  if (lines.includes("mcp-undo.timer")) return text("上一次改动还没结束，主机会在 300 秒内自己还原，请过 5 分钟再试。", true);
  const ports = lines.filter((l) => l.startsWith("port ")).map((l) => Number(l.slice(5)));
  if (port && lines.includes("ssh.socket")) return refuse("ssh.socket 正在运行，请先执行 systemctl disable --now ssh.socket && systemctl enable --now ssh.service。");
  if (!ports.includes(old)) return refuse(`别名的端口 ${old} 不在 sshd -T 里，请先核对端口转发。`);
  if (retire && !ports.includes(retire)) return refuse(`sshd -T 里没有 ${retire}，请核对要关的端口。`);

  const changes: Changes = new Map();
  const from = retire ?? old, to = port ? [old, port] : [];
  const addPort = port && !ports.includes(port);
  const expected = addPort ? [...ports, port] : ports.filter((p) => p !== retire);
  const files = new Map(lines.filter((l) => l.startsWith("/etc/")).map((line) => {
    const i = line.lastIndexOf(" ");
    return [line.slice(0, i), Buffer.from(line.slice(i + 1), "base64").toString()];
  }));
  let hasPort = false;
  for (const [file, before] of files) {
    if (!file.startsWith("/etc/ssh/") || (port && !addPort)) continue;
    const after = movePort("sshd", before, from, to);
    if (/^[ \t]*Port[ \t=]+\d+/im.test(before)) hasPort = true;
    if (before !== after) changes.set(file, { before, after });
  }
  if (addPort && !hasPort) changes.set(dropIn, { before: files.get(dropIn), after: `Port ${old}\nPort ${port}\n${files.get(dropIn) ?? ""}` });
  const nft = lines.includes("nft"), before = files.get(NFT_FILE);
  const { after, count, hasTable } = moveNft(before ?? "", from, to);
  if (count) changes.set(NFT_FILE, { before, after });
  let firewall = "没有启用";
  if (nft || hasTable) {
    // 文件管重启以后，运行中的表管现在，两边可能不一样，都要核对。文件不用改又加载不了时，只看运行中的。
    const live = nft && !count;
    const list = [`${ROOT}\nset -e`];
    if (hasTable) list.push(TABLE_OF, live ? "table_of - 2>/dev/null || :" : "table_of -");
    list.push(`echo '${LIVE}'`);
    if (live) list.push("nft -s list table inet filter");
    const table = await runRaw(host, sh(list.join("\n")), { ...access, stdin: hasTable ? after : undefined });
    if (table.omitted?.stdout) return text(TRUNCATED_CONFIG, true);
    if (table.code !== 0) return refuse(`${live ? "读不到运行中的规则" : "候选规则加载不了，请检查 nft 的输出"}。${reason(table)}\n`);
    const tables = table.stdout.split(`${LIVE}\n`), saved = tables[0];
    const left = [...new Set(tables.flatMap((t) => portRules(t, from, port)))];
    // 现在能登录不代表重启后也能：开机规则默认拒绝时，留下的端口至少要有一条规则管着。
    if (!port && (count || portRules(saved, from).length) && /\bhook input\b[^\n]*\bpolicy drop\b/.test(saved)
      && !expected.some((p) => portRules(saved, p).length)) {
      return refuse(`${NFT_FILE} 里没有单独放行 ${expected.join("、")} 的规则，关掉 ${from} 后主机一重启就可能登录不上。请先用 firewall 加上放行规则再重试。\n`);
    }
    if (port) {
      if (left.length) return refuse(`这些防火墙规则管着旧端口 ${from}，工具没法自动加上 ${port}，请先用 firewall 手工加好再重试：\n${left.join("\n")}\n`);
      firewall = count ? `已在 ${count} 条规则里加上 ${port}` : tables.some((t) => portRules(t, port).length) ? `规则里已经有 ${port}` : "规则里没有单独写旧端口，没有动";
    } else {
      firewall = count ? `已从 ${count} 条放行规则里去掉 ${from}` : `没有单独放行 ${from} 的规则，没有动`;
      if (left.length) firewall += `；这些规则还管着 ${from}，没有动：\n${left.join("\n")}`;
    }
  }
  const value = guardedPorts(lines), next = value && newBanPorts(value, expected, retire);
  if (next) changes.set(BAN_FILE, { before: files.get(BAN_FILE), after: `# 由 remote-ssh-mcp 的 ssh_port 写入，会盖过 jail.local 里 sshd 的 port。想自己管就删掉这个文件。
[sshd]
port = ${next}
` });
  const loginError = (err: string | null) => {
    if (!err || err === "调用已取消。") return err;
    if (!port) return `关掉旧端口后，从本机登录不上：${err}`;
    if (!/timed out|超时/i.test(err)) return `新端口 ${port} 从本机登录不上：${err}`;
    const timeout = `新端口 ${port} 从本机连不上（超时）。`;
    if (nft && !changes.has(NFT_FILE)) return `${timeout}主机防火墙的规则没有改动，请先确认主机防火墙和云防火墙都放行了 TCP ${port} 再重试。`;
    return `${timeout}${nft ? "主机防火墙规则已加上新端口，" : ""}多半是云防火墙没有放行 TCP ${port}，请用户先在云控制台放行再重试。`;
  };
  const verify = async () => loginError(await canLogin(host, port ? { hostname, port } : {}, extra));
  const skip = !changes.size && port && lines.includes(`listen ${port}`);
  const result = skip ? { out: "本次未改动" } : await changeHost(host, access, changes, expected, retire, verify);
  if ("error" in result) return text(result.error, true);
  const [backup, ...committed] = result.out.split("\n");
  const status = `主机防火墙：${firewall}
fail2ban：${banStatus(skip ? lines : committed, expected, port)}${next ? `（写在 ${BAN_FILE}）` : ""}
备份：主机 ${backup}`;
  if (!port) return text(`SSH 端口 ${retire} 已关闭，现在监听 ${expected.join("、")}。\n${status}`);

  const date = new Date().toLocaleDateString("sv-SE").replaceAll("-", "");
  const dir = join(home, "ops-backups", `${date}-ssh-port`);
  let written = false;
  try {
    const conn = connArgs(host, { port });
    conn.args.push("-o", "StrictHostKeyChecking=accept-new");
    const saved = await runSsh(host, "true", { conn, signal: extra?.signal, timeoutS: 15 });
    if (saved.code !== 0) throw new Error(loginError(saved.cancelled ? "调用已取消。" : saved.timedOut ? "连接超时。" : saved.stderr) || "无法把新端口记进 known_hosts。");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // 等主机的这段时间里，同时跑的另一次调用可能改过 config，所以写之前重新算。
    for (const [file, content] of planAliasPort(aliases, port, configPath)) {
      copyFileSync(file, join(dir, `${file.slice(1).replaceAll("/", "_")}.${Date.now()}`));
      writeConfig(file, content);
      written = true;
    }
    for (const name of aliases) {
      if (endpoint(name, configPath).port !== port) throw new Error(`ssh -G 显示 ${name} 没有用上 ${port}。`);
    }
    const err = loginError(await canLogin(host, {}, extra));
    if (err) throw new Error(err);
  } catch (e) {
    // 只改回自己的别名，不用备份整份覆盖，免得冲掉别的调用写进去的改动。
    const why = redact((e as Error).message);
    if (written) {
      if (await canLogin(host, { port: old }).catch(() => true)) return text(`${why} 旧端口 ${old} 已经登录不上，本机 ssh config 留在新端口 ${port}，请检查后重试。`, true);
      for (const [file, content] of planAliasPort(aliases, old, configPath)) writeConfig(file, content);
    }
    return text(`${why} 本机 ssh config 仍用旧端口 ${old}，主机上新旧端口都开着，请检查本机配置后重试。`, true);
  }
  return text(`SSH 端口 ${port} 已启用，旧端口 ${old} 仍开着。
本机 ssh config 已改为 ${port}：${aliases.join("、")}
${status}，本机 ${dir}/
其他机器和客户端都换到新端口后，再传 retire: ${old} 关掉旧端口。`);
}
