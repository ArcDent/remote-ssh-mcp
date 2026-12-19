#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerCloudflare } from "./tools/cloudflare.js";
import { toolFilter } from "./tools/common.js";
import { registerExec } from "./tools/exec.js";
import { registerFiles } from "./tools/files.js";
import { registerFirewall } from "./tools/firewall.js";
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
    "在 ~/.ssh/config 里的主机上跑命令用 exec，不要在本机 shell 里直接敲 ssh；耗时长的命令把 timeout 设大直接跑，不用放后台再轮询。",
    on("reboot") && "要重启 Linux 或 Windows 主机，包括重启进 BIOS/UEFI 设置，用 reboot 工具；exec、pipe 里的重启命令默认会被拦下。",
    on("firewall") && "查看、修改 nftables 防火墙用 firewall。",
    on("ssh_port") && "换 SSH 端口用 ssh_port，不要用 exec 改 sshd 配置。",
  ].filter(Boolean).join("\n") },
);
registerExec(server, on);
registerFiles(server, on);
registerPipe(server, on);
registerReboot(server, on);
registerFirewall(server, on);
registerSshPort(server, on);
registerNet(server, on);
registerCloudflare(server, on);
await server.connect(new StdioServerTransport());
