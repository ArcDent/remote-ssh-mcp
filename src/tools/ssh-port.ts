import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { aliasesAt, assertHost, endpoint, planAliasPort } from "../hosts.js";
import { redact, text } from "../output.js";
import { connArgs, runSsh } from "../ssh.js";
import { hostArg, runRaw, sh, shQuote, sudoArgs, type ToolExtra, type ToolFilter } from "./common.js";
import { BACKUP_FN } from "./files.js";
import { CHECK_NFT, LOAD_TABLE } from "./firewall.js";
import { canLogin, checkFile, guardedChange, ROOT, type Access } from "./guarded.js";

type Kind = "sshd" | "nft" | "fail2ban";
/** 把文本里的旧端口换成 to 里的端口；没有单独写着旧端口时原样返回。 */
export function movePort(kind: Kind, text: string, from: number, to: number[], remaining: number[] = []): string {
  const others = new Set<string>(); // 挂在 input 以外的链，里面的规则不动
  let chain = "";
  return text.replace(/^([^\r\n]*)(\r?\n|$)/gm, (line, body: string, eol: string) => {
    const code = body.split("#", 1)[0];
    if (kind === "sshd") {
      const m = /^(\s*Port[\s=]+)(\d+)\s*$/i.exec(code);
      if (!m || Number(m[2]) !== from) return line;
      if (!to.length) return "";
      return to.map((p) => m[1] + p).join(eol || "\n") + line.slice(m[1].length + m[2].length);
    }
    const nft = kind === "nft";
    if (nft) {
      chain = /^\s*(?:(?:add|insert)\s+)?(?:chain|rule)\s+(?:\w+\s+\w+\s+)?([\w.-]+)/.exec(code)?.[1] ?? chain;
      const hook = /\bhook\s+(\w+)/.exec(code);
      if (hook && hook[1] !== "input") others.add(chain);
      if (others.has(chain)) return line;
    }
    const m = nft ? /\btcp\s+dport\s+(?:\{\s*([^}]+?)\s*\}|(\d+)\b(?!\s*-))/.exec(code)
      : /^\s*port\s*=\s*(.*?)(?:\s*;.*|\s*)$/i.exec(code);
    if (!m) return line;
    const list = m[1] ?? m[2];
    const items = list.split(/\s*,\s*/);
    if (!items.includes(String(from)) || (to.length && to.every((p) => items.includes(String(p))))) return line;
    const sep = /,\s*/.exec(list)?.[0] ?? (nft ? ", " : ",");
    const ports = items.flatMap((p) => p === String(from) ? to.map(String) : [p]).join(sep) || (nft ? "" : remaining.join(sep));
    if (nft && !ports) return /;\s*\S|\}/.test(code.replace(m[0], "")) ? line : "";
    const at = m.index + m[0].indexOf(list);
    return line.slice(0, at) + (nft && m[2] ? `{ ${ports} }` : ports) + line.slice(at + list.length);
  });
}

const banPorts = `if systemctl is-active --quiet fail2ban; then
  for i in 1 2 3 4 5; do fail2ban-client ping >/dev/null 2>&1 && break; sleep 1; done
  a=$(fail2ban-client get sshd actions 2>/dev/null | tail -1 | cut -d, -f1)
  ports=$(fail2ban-client get sshd action "$a" port 2>/dev/null) || ports=
  echo "fail2ban $ports"
fi`;

function banStatus(lines: string[], port?: number) {
  const value = lines.find((l) => /^fail2ban( |$)/.test(l))?.slice(9).trim();
  if (value === undefined) return "没在运行";
  if (!value) return "读不到它守着哪个端口，请检查";
  const missing = port && !value.split(",").some((range) => {
    const [lo, hi = lo] = range.split(/[:-]/).map(Number);
    return lo <= port && port <= hi;
  });
  return `现在守着 ${value}` + (missing ? `，没有新端口 ${port}，请检查 /etc/fail2ban 里 sshd 的 port` : "");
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
for p in /etc/ssh/sshd_config /etc/ssh/sshd_config.d/*.conf /etc/nftables.conf /etc/fail2ban/jail.local /etc/fail2ban/jail.d/*.conf /etc/fail2ban/jail.d/*.local; do
  [ -f "$p" ] || continue
  printf '%s ' "$p"; base64 -w0 < "$p"; echo
done`;

type Changes = Map<string, { before?: string; after: string }>;
async function changeHost(host: string, access: Access, changes: Changes,
  nft: boolean, ban: boolean, expected: number[], retire: number | undefined, verify: () => Promise<string | null>) {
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
    if (path === "/etc/nftables.conf") prepare.push(CHECK_NFT, `if [ -e "$d/live" ]; then candidate "$d/new${i}"; fi`);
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
  let previous: string | undefined, hasPort = false, opened = false;
  for (const line of lines.filter((l) => l.startsWith("/etc/"))) {
    const i = line.lastIndexOf(" "), file = line.slice(0, i);
    const kind = file.startsWith("/etc/ssh/") ? "sshd" : file.startsWith("/etc/fail2ban/") ? "fail2ban" : "nft";
    if (kind === "sshd" && port && !addPort) continue;
    const before = Buffer.from(line.slice(i + 1), "base64").toString();
    const after = movePort(kind, before, from, to, expected);
    // 加端口时规则里写着旧端口，新端口就在旁边；关端口时要真的去掉了才算改过。
    if (kind === "nft") opened = (port ? movePort(kind, before, from, [0]) : after) !== before;
    if (file === dropIn) previous = before;
    if (kind === "sshd" && /^[ \t]*Port[ \t=]+\d+/im.test(before)) hasPort = true;
    if (before !== after) changes.set(file, { before, after });
  }
  if (addPort && !hasPort) changes.set(dropIn, { before: previous, after: `Port ${old}\nPort ${port}\n${previous ?? ""}` });
  const nft = lines.includes("nft"), changedNft = changes.has("/etc/nftables.conf");
  const loginError = (err: string | null) => {
    if (!err || err === "调用已取消。") return err;
    if (!port) return `关掉旧端口后，从本机登录不上：${err}`;
    if (!/timed out|超时/i.test(err)) return `新端口 ${port} 从本机登录不上：${err}`;
    const timeout = `新端口 ${port} 从本机连不上（超时）。`;
    if (nft && !changedNft) return `${timeout}主机防火墙的规则没有改动，请先确认主机防火墙和云防火墙都放行了 TCP ${port} 再重试。`;
    return `${timeout}${nft ? "主机防火墙已经放行，" : ""}多半是云防火墙没有放行 TCP ${port}，请用户先在云控制台放行再重试。`;
  };
  const verify = async () => loginError(await canLogin(host, port ? { hostname, port } : {}, extra));
  const skip = !changes.size && port && lines.includes(`listen ${port}`);
  const result = skip ? { out: "本次未改动" } : await changeHost(host, access, changes,
    changedNft, [...changes.keys()].some((file) => file.startsWith("/etc/fail2ban/")), expected, retire, verify);
  if ("error" in result) return text(result.error, true);
  const action = port ? `已放行 ${port}` : `已移除 ${retire}`;
  const [backup, ...committed] = result.out.split("\n");
  const status = `主机防火墙：${!nft ? "没有启用" : opened ? action : "规则里没有单独写旧端口，没有动"}
fail2ban：${banStatus(skip ? lines : committed, port)}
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
      writeFileSync(file, content);
      written = true;
    }
    for (const name of aliases) {
      if (endpoint(name, configPath).port !== port) throw new Error(`ssh -G 显示 ${name} 没有用上 ${port}。`);
    }
    const err = loginError(await canLogin(host, {}, extra));
    if (err) throw new Error(err);
  } catch (e) {
    // 只改回自己的别名，不用备份整份覆盖，免得冲掉别的调用写进去的改动。
    if (written) for (const [file, content] of planAliasPort(aliases, old, configPath)) writeFileSync(file, content);
    return text(`${redact((e as Error).message)} 本机 ssh config 仍用旧端口 ${old}，主机上新旧端口都开着，请检查本机配置后重试。`, true);
  }
  return text(`SSH 端口 ${port} 已启用，旧端口 ${old} 仍开着。
本机 ssh config 已改为 ${port}：${aliases.join("、")}
${status}，本机 ${dir}/
其他机器和客户端都换到新端口后，再传 retire: ${old} 关掉旧端口。`);
}
