import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { redact, text } from "../output.js";
import { hostArg, runRaw, sh, sudoArgs, type ToolExtra, type ToolFilter } from "./common.js";
import { applyEdits, BACKUP_FN, editsArg } from "./files.js";
import { canLogin, checkFile, guardedChange, ROOT } from "./guarded.js";

const check = `other_firewall() {
  echo "这台主机用的是 $1，firewall 只管 nftables；请用 exec 跑 $2。" >&2; exit 1
}
if systemctl is-active --quiet firewalld; then other_firewall firewalld firewall-cmd; fi
if LC_ALL=C ufw status 2>/dev/null | grep -qx 'Status: active'; then other_firewall ufw ufw; fi
command -v nft >/dev/null || { echo '找不到 nft 命令，请先安装 nftables。' >&2; exit 1; }`;

// 只替换自己的表，直接加载原文件里的 flush ruleset 会清掉其他服务的规则。
export const LOAD_TABLE = `load_table() { { echo 'table inet filter'; echo 'delete table inet filter'; cat "$1"; } > "$d/load" && nft -f "$d/load"; }`;
const hint = "如果报 Interface does not exist，把 iif、oif 改成 iifname、oifname。";
const badCandidate = `echo '候选规则加载不了，请检查 nft 的输出。${hint}' >&2; exit 1`;
const compare = `table_of() { unshare -n sh -c 'nft -f "$1" && nft -s list table inet filter' sh "$1"; }
tables=$(nft list tables)
if echo "$tables" | grep -qx 'table inet filter'; then touch "$d/live"; fi
matches() {
  nft -s list table inet filter > "$d/running" || return 1
  table_of /etc/nftables.conf > "$d/file" || { echo '/etc/nftables.conf 在隔离环境里加载不了，没法核对。${hint}' >&2; return 3; }
  diff "$d/running" "$d/file"
}`;

export const CHECK_NFT = `${compare}
candidate() { table_of "$1" > "$d/candidate" || { ${badCandidate}; }; }
if [ -e "$d/live" ]; then
  matches >&2 || { [ $? = 3 ] || echo '运行中的规则和文件不一致，重新加载会冲掉临时规则，请先核对差异。' >&2; exit 1; }
fi`;

const view = `echo '== /etc/nftables.conf'
if [ -f /etc/nftables.conf ]; then cat /etc/nftables.conf; echo; else echo '没有这个文件'; fi
d=$(mktemp -d); trap 'rm -rf "$d"' EXIT
${compare}
if [ ! -e "$d/live" ]; then echo '== 运行中没有 table inet filter'
elif matches > "$d/diff" 2>&1; then echo '== 运行中的规则：和文件一致'
elif [ $? = 3 ]; then cat "$d/diff"
else echo '== 运行中的规则：和文件不一致（< 运行中，> 文件）'; cat "$d/diff"; fi
echo '== 对外监听'
ss -Hltnup | awk '$5 !~ /^(127\\.|\\[::1\\]|\\[::ffff:127\\.)/ {print $1,$5,$7}'`;

// 探针表能识别候选里的 flush ruleset，避免清掉 docker 和 fail2ban 的表。
const prepare = `${check}
cat > "$d/new"
found=$(unshare -n sh -c 'nft add table inet mcp_probe && nft -f "$1" && nft list tables' sh "$d/new") || { ${badCandidate}; }
[ "$(echo "$found" | sort)" = 'table inet filter
table inet mcp_probe' ] || { echo "候选动到了别的表，或者清空了全部规则，请检查候选：$found" >&2; exit 1; }
${CHECK_NFT}
candidate "$d/new"
unshare -n sh -c 'nft -f "$1" && nft -f "$1" && nft -s list table inet filter' sh "$d/new" > "$d/twice" || { ${badCandidate}; }
cmp -s "$d/candidate" "$d/twice" || { echo '开头要先写 table inet filter 和 flush table inet filter 两行，否则重复加载时新旧规则会叠在一起。' >&2; exit 1; }
if [ -e "$d/live" ] && cmp -s "$d/new" /etc/nftables.conf; then exit 40; fi`;

const commit = `${BACKUP_FN}
p=/etc/nftables.conf
echo '防火墙规则已生效，并写进 /etc/nftables.conf。'
t=$(mktemp /etc/.nftables.XXXXXX)
if [ -f "$p" ]; then
  diff "$p" "$d/new" || [ $? = 1 ]
  bk "$p" firewall > "$d/backup"; head -1 "$d/backup"
  cp -p "$p" "$t"
else chmod 644 "$t"; fi
cat "$d/new" > "$t"; mv -f "$t" "$p"
stop=$(systemctl show nftables -p ExecStop)
if echo "$stop" | grep -q 'flush ruleset'; then
  dir=/etc/systemd/system/nftables.service.d; mkdir -p "$dir"
  printf '%s\\n' '[Service]' 'ExecStop=' 'ExecStop=/usr/sbin/nft delete table inet filter' > "$dir/10-no-flush-ruleset.conf"
  systemctl daemon-reload
fi
if ! systemctl is-enabled --quiet nftables; then systemctl enable --now nftables; echo '已设成开机加载。'; fi`;

const inputSchema = { host: hostArg, content: z.string().optional(), edits: editsArg, ...sudoArgs };
export function registerFirewall(server: McpServer, on: ToolFilter) {
  if (on("firewall")) server.registerTool("firewall", {
    description: "查看或修改 Linux 主机的防火墙，只管 /etc/nftables.conf 里自己的 table inet filter。只传 host：返回规则文件、运行中的规则和文件是否一致、对外监听的端口。传 content（整份）或 edits（局部替换）：先只让新规则生效，从本机重新登录成功才写进文件，登录不上自动还原。管不到云防火墙和 docker 发布的端口。sudo、pswd 同 exec。",
    inputSchema,
  }, (args, extra) => firewall(args, extra));
}

export async function firewall({ host, content, edits, sudo, pswd }: z.infer<z.ZodObject<typeof inputSchema>>, extra?: ToolExtra) {
  const access = { sudo, pswd, extra };
  let unchanged = "";
  if (edits && content !== undefined) return text("content 和 edits 只能传一个。主机没有改动。", true);
  if (content === undefined) {
    const r = await runRaw(host, sh(`${ROOT}\nset -e\n${check}\n${edits ? "cat /etc/nftables.conf" : view}`), access);
    if (r.code !== 0) return text(`${redact(r.stderr)}主机没有改动。`, true);
    if (!edits) return text(redact(r.stdout));
    unchanged = checkFile("/etc/nftables.conf", r.stdout);
    try { content = applyEdits(r.stdout, edits); }
    catch (e) { return text(`${(e as Error).message}主机没有改动。`, true); }
  }
  const result = await guardedChange(host, {
    prepare: `${unchanged}\n${prepare}`, stdin: content, commit,
    apply: `${LOAD_TABLE}\nload_table "$d/candidate"`,
    undo: `${LOAD_TABLE}\nif [ -e "$d/live" ]; then load_table "$d/running"; else nft delete table inet filter; fi`,
    verify: async () => {
      const err = await canLogin(host, {}, extra);
      return err && err !== "调用已取消。" ? `新规则生效后，从本机登录不上：${err}` : err;
    },
  }, access);
  return "error" in result ? text(result.error, true) : text(result.out);
}
