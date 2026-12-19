#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerCloudflare } from "./tools/cloudflare.js";
import { toolFilter } from "./tools/common.js";
import { registerExec } from "./tools/exec.js";
import { registerFiles } from "./tools/files.js";
import { registerNet } from "./tools/net.js";
import { registerPipe } from "./tools/pipe.js";
import { registerReboot } from "./tools/reboot.js";

// 源码和构建产物都在包根目录的下一层，package.json 就在上一级
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const on = toolFilter(process.env.SSH_MCP_TOOLS);
const server = new McpServer(
  { name: "remote-ssh", version },
  on("reboot") ? { instructions: "要重启 Linux 或 Windows 主机，包括重启进 BIOS/UEFI 设置，用 reboot 工具；exec、pipe 里的重启命令默认会被拦下。" } : undefined,
);
registerExec(server, on);
registerFiles(server, on);
registerPipe(server, on);
registerReboot(server, on);
registerNet(server, on);
registerCloudflare(server, on);
await server.connect(new StdioServerTransport());
