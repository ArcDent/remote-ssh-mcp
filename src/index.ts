#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerCloudflare } from "./tools/cloudflare.js";
import { toolFilter } from "./tools/common.js";
import { registerExec } from "./tools/exec.js";
import { registerFiles } from "./tools/files.js";
import { registerFirewall } from "./tools/firewall.js";
import { closeAllMonitors, registerMonitor } from "./tools/monitor.js";
import { registerNet } from "./tools/net.js";
import { registerPipe } from "./tools/pipe.js";
import { registerReboot } from "./tools/reboot.js";
import { registerSshPort } from "./tools/ssh-port.js";

// 源码和构建产物都在包根目录的下一层，package.json 就在上一级
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const on = toolFilter(process.env.SSH_MCP_TOOLS);
const server = new McpServer(
  { name: "remote-ssh", version },
  { instructions: [
    "在 ~/.ssh/config 里的主机上做事，按下面选工具，不要在本机 shell 里直接敲 ssh、scp。exec 直接调用，其他工具要用时还没加载再按名字搜索。",
    "- 跑命令：exec。耗时长的把 timeout 设大直接跑，不用放后台再轮询。",
    on("pipe") && "- 把本机文件传到主机，或在主机之间搬数据：pipe。",
    on("reboot") && "- 重启 Linux 或 Windows 主机，包括重启进 BIOS/UEFI 设置：reboot。exec、pipe 里的重启命令默认会被拦下。",
    on("firewall") && "- 查看、修改 nftables 防火墙：firewall，不要用 exec 跑 nft 或改 /etc/nftables.conf。",
    on("ssh_port") && "- 换 SSH 端口：ssh_port，不要用 exec 改 sshd 配置。",
    on("xui_api") && "- 调 x-ui、3x-ui 面板接口：xui_api。",
  ].filter(Boolean).join("\n") },
);
registerExec(server, on);
registerMonitor(server, on);
registerFiles(server, on);
registerPipe(server, on);
registerReboot(server, on);
registerFirewall(server, on);
registerSshPort(server, on);
registerNet(server, on);
registerCloudflare(server, on);
process.stdin.once("end", closeAllMonitors);
process.stdin.once("close", closeAllMonitors);
process.once("exit", closeAllMonitors);
process.once("SIGINT", () => process.exit(130));
process.once("SIGTERM", () => process.exit(143));
await server.connect(new StdioServerTransport());
