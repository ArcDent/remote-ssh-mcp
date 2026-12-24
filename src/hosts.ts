import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";

export const DEFAULT_SSH_CONFIG = join(homedir(), ".ssh", "config");

/** `ssh -G` 的输出，也就是别名实际用的连接参数。 */
export function resolvedConfig(host: string, configPath?: string): string {
  return execFileSync("ssh", [...(configPath ? ["-F", configPath] : []), "-G", "--", host], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
}

/** 别名实际连的地址、端口和跳板。 */
export function endpoint(host: string, configPath?: string) {
  const config = resolvedConfig(host, configPath);
  return { hostname: /^hostname (.+)$/m.exec(config)![1], port: Number(/^port (\d+)$/m.exec(config)![1]),
    proxyjump: /^proxyjump (.+)$/m.exec(config)?.[1], proxycommand: /^proxycommand (.+)$/m.exec(config)?.[1] };
}

/** 地址、端口和跳板都相同的别名。 */
export function aliasesAt(at: ReturnType<typeof endpoint>, configPath?: string): string[] {
  const hosts = new Set<string>();
  collect(configPath ?? DEFAULT_SSH_CONFIG, hosts, new Set(), new Map());
  return [...hosts].filter((host) => {
    const target = endpoint(host, configPath);
    return target.hostname === at.hostname && target.port === at.port &&
      target.proxyjump === at.proxyjump && target.proxycommand === at.proxycommand;
  });
}

/** 算出把这些别名的 Port 改成 port 后的文件内容，只算不写；改不了就抛错。 */
export function planAliasPort(aliases: string[], port: number, configPath = DEFAULT_SSH_CONFIG): Map<string, string> {
  const files = new Map<string, string>(), plan = new Map<string, string>(), missing = new Set(aliases);
  collect(configPath, new Set(), new Set(), files);
  for (const [file, before] of files) {
    const after = before.split(/(?=^[ \t]*(?:Host|Match)[ \t=])/im).map((block) => {
      const header = /^[ \t]*Host[ \t=]+([^#\r\n]+)/i.exec(block);
      if (!header) return block;
      const names = header[1].trim().split(/\s+/).map((name) => name.replace(/^(["'])(.*)\1$/, "$2"));
      if (!names.some((name) => aliases.includes(name))) return block;
      if (names.length !== 1) throw new Error(`Host ${names.join(" ")} 共用一段配置，请先把别名单独写一段。`);
      missing.delete(names[0]);
      const line = /^([ \t]*Port[ \t=]+"?)\d+/gim;
      if (line.test(block)) return block.replace(line, `$1${port}`);
      const indent = /\n([ \t]*)/.exec(block)?.[1] ?? "";
      return block.replace(/^[^\r\n]*/, (s) => s + (block.includes("\r\n") ? "\r\n" : "\n") + indent + `Port ${port}`);
    }).join("");
    if (after !== before) plan.set(realpathSync(file), after);
  }
  if (missing.size) throw new Error(`找不到独立的 Host 段，请检查别名 ${[...missing].join("、")}。`);
  return plan;
}

/** ssh config 及其 Include 的文件里写明的 Host 别名，不含通配和取反模式。 */
export function listHosts(configPath = DEFAULT_SSH_CONFIG): string[] {
  const hosts = new Set<string>();
  collect(configPath, hosts, new Set());
  return [...hosts];
}

/** `host` 不是其中之一时抛错，报错里列出所有可用别名。 */
export function assertHost(host: string, configPath = DEFAULT_SSH_CONFIG): void {
  const hosts = listHosts(configPath);
  if (!hosts.includes(host)) {
    throw new Error(`未知主机「${host}」。请用 ~/.ssh/config 里的别名：${hosts.join(", ")}`);
  }
}

function collect(file: string, hosts: Set<string>, seen: Set<string>, files?: Map<string, string>): void {
  if (seen.has(file)) return;
  seen.add(file);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return;
  }
  files?.set(file, text);
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(\S+?)(?:\s*=|(?=\s))(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const args: string[] = [];
    for (const [word, quoted, single, comment] of m[2].matchAll(/"([^"]*)"|'([^']*)'|(\s#)|\S+/g)) {
      if (comment) break;
      const arg = quoted ?? single ?? word;
      if (arg) args.push(arg);
    }
    if (key === "host") {
      for (const pattern of args) {
        if (!/[*?!]/.test(pattern)) hosts.add(pattern);
      }
    } else if (key === "include") {
      for (const pattern of args) {
        for (const inc of expandInclude(pattern)) collect(inc, hosts, seen, files);
      }
    }
  }
}

/** Include 的相对路径按 ~/.ssh 解析；支持 `~`，路径最后一段支持 `*`、`?` 通配。 */
function expandInclude(pattern: string): string[] {
  let p = pattern.replace(/^~(?=\/|$)/, homedir());
  if (!isAbsolute(p)) p = join(homedir(), ".ssh", p);
  const name = basename(p);
  if (!/[*?]/.test(name)) return [p];
  const dir = dirname(p);
  const re = new RegExp(
    "^" + name.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$",
  );
  try {
    return readdirSync(dir)
      .filter((f) => re.test(f))
      .sort()
      .map((f) => join(dir, f))
      .filter((f) => statSync(f).isFile());
  } catch {
    return [];
  }
}
