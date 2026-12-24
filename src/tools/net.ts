import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { formatResult } from "../output.js";
import { connArg, hostArg, maxCharsArg, runRaw, sh, shQuote, sudoArgs, type ToolFilter } from "./common.js";

/** x-ui 和 3x-ui 放面板库的位置，按顺序用第一个存在的。 */
const XUI_DBS = ["/etc/x-ui/x-ui.db", "/opt/3x-ui/db/x-ui.db"];

/**
 * 面板地址从 x-ui 的 settings 表读取（webListen/webPort/webBasePath/webCertFile），token 从
 * /etc/x-ui-api-token 读取，两者都不经过本机。找不到库或读库出错时直接退出，不拿默认地址去试；
 * 库里没有某项设置时才用面板自己的默认值。路径里不能有空格。
 */
export function xuiBase(dbs = XUI_DBS, tokenFile = "/etc/x-ui-api-token"): string {
  return `
T=$(cat ${shQuote(tokenFile)}) || exit 1
dbs=${shQuote(dbs.join(" "))}
for db in $dbs; do [ -e "$db" ] && break; done
[ -e "$db" ] || { echo "x-ui.db not found (tried $dbs); pass sudo if they are not readable" >&2; exit 1; }
q() { sqlite3 -readonly "$db" "select value from settings where key='$1'"; }
L=$(q webListen) && P=$(q webPort) && B=$(q webBasePath) && C=$(q webCertFile) || exit 1
case "$L" in ''|0.0.0.0|::) L=127.0.0.1;; *:*) L="[$L]";; esac
[ -n "$P" ] || P=2053
S=http; [ -n "$C" ] && S=https
B=\${B%/}; case "$B" in ''|/*) ;; *) B="/$B";; esac
U="$S://$L:$P$B"`;
}

export function xuiRequest(method: string, path: string, body?: string): string {
  const data = body !== undefined ? ` -H 'Content-Type: application/json' --data-binary @-` : "";
  // 令牌不能进进程参数，旧版 curl 只支持用 -K 从文件读请求头。
  return `
o=$(mktemp) || exit 1
trap 'rm -f "$o" "$h"' EXIT
h=$(mktemp) || exit 1
printf 'header = "Authorization: Bearer %s"\\n' "$T" > "$h" || exit 1
code=$(curl -sS -k --max-time 20 -o "$o" -w '%{http_code}' -X ${method} -K "$h"${data} "$U/"${shQuote(path.replace(/^\/+/, ""))})
rc=$?
cat "$o"
[ "$rc" -eq 0 ] || { printf 'curl 退出码 %s，响应可能不完整\\n' "$rc" >&2; exit "$rc"; }
case "$code" in 2*) ;; *) echo "http=$code" >&2; exit 22;; esac`;
}

export function registerNet(server: McpServer, on: ToolFilter): void {
  if (on("xui_api")) server.registerTool(
    "xui_api",
    {
      description:
        "调用主机上 x-ui/3x-ui 面板的接口，Bearer token 在远端注入，面板地址从 x-ui.db 读取。" +
        'path 相对于面板根路径，如 "panel/api/server/status"、"panel/api/inbounds/list"。',
      inputSchema: {
        host: hostArg,
        path: z.string().min(1),
        method: z.enum(["GET", "POST", "PUT", "DELETE"]).default("GET"),
        body: z.string().optional().describe("JSON 请求体"),
        max_chars: maxCharsArg,
        ...sudoArgs,
        conn: connArg,
      },
    },
    async ({ host, path, method, body, max_chars, sudo, pswd, conn }, extra) => {
      const r = await runRaw(host, sh(xuiBase() + xuiRequest(method, path, body)), { stdin: body, extra, sudo, pswd, conn });
      return { ...formatResult(r, max_chars), isError: r.code !== 0 };
    },
  );
}
