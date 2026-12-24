# remote-ssh-mcp

给 AI agent 用的远程运维 MCP 服务。说出 `~/.ssh/config` 里的主机别名就能直接干活，不用自己拼 ssh 命令和多层引号。

- **减轻LLM运维负担**：
  - 支持多机并发、标准输入传脚本、主机间内存直传
  - 每次调用**独立直连**并带**保活**，半开断链约 45 至 60 秒自动断开，不留僵尸连接
- **全自动备份&回退**：
  - 写文件前自动备份到 `~/ops-backups/`，支持写后校验失败自动还原
  - 改防火墙和换 SSH 端口先挂定时回滚，重新登录成功才保留
- **存在隐私保护机制**：
  - 输出里的密码和 token 默认打码
  - 重启、关机、装卸包这类高危命令默认拦截
- **配套 Claude Code 插件**：
  - 装上 `remote-files` 后，直接用自带的 Read、Edit、Write、Bash、Monitor 操作远端文件和日志
  - 本机无需拉取副本，改动后再回传

## 实测对比

用同一套 10 道 Linux 运维题，对 DeepSeek v4.1 Flash 进行实际测试，每题每种模式跑 3 次取平均，结果如下：

- 在三种模式下均 30/30 满分通过
- 相比只用 Bash 和 SSH，装上 `remote-ssh-mcp` 和 `remote-files` 插件后，每题平均少用 **51%** Token，耗时缩短 **38%**
- 装上插件后，LLM 全程没有手敲 ssh 命令，因而也规避了可能出现的拼写问题

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/benchmark-ds-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/benchmark-ds-light.svg">
  <img alt="remote-ssh-mcp 实测（2026 年 12 月）：不用工具、只装 MCP、MCP 加插件三种模式的每题平均 Token 分别为 226k、116k、110k，平均总耗时分别为 49.3、29.5、30.7 秒。" src="docs/assets/benchmark-ds-light.svg">
</picture>

## 安装

环境要求：Node.js 20.3 及以上，本机装有 OpenSSH 客户端且 `~/.ssh/config` 里的目标主机已配置免密登录。

把下面配置加进 MCP 客户端，`npx` 会自动拉取最新版；需要固定版本可写成 `@arcdent/remote-ssh-mcp@0.6.0`：

```json
{
  "mcpServers": {
    "remote-ssh": {
      "command": "npx",
      "args": ["-y", "@arcdent/remote-ssh-mcp"]
    }
  }
}
```

<details>
<summary>Claude Code</summary>

```sh
claude mcp add remote-ssh -s user -- npx -y @arcdent/remote-ssh-mcp
```

按需通过 `-e` 传入环境变量，例如 `-e SSH_MCP_TOOLS=all -e SSH_MCP_ALLOW_PKG=1`。

</details>

<details>
<summary>Cursor / 从源码运行</summary>

Cursor 把上面的 JSON 加进 `~/.cursor/mcp.json`，环境变量写在同级的 `"env"` 里。

从源码运行时先执行 `npm install`，再把配置改成 `"command": "node"`、`"args": ["/path/to/remote-ssh-mcp/dist/index.js"]`。

</details>

## 配套 Claude Code 插件

装上 `remote-files` 插件后，Claude Code 自带工具就能直接通过 `/ssh/<别名>/<路径>` 和 `/ssh-sudo/<别名>/<路径>` 操作远端主机：

```sh
claude plugin install remote-files --marketplace ArcDent/remote-ssh-mcp
```

- **支持能力**：
  - Read 文本、图片、PDF 和 `.ipynb`
  - Edit、Write 改写文件并自动备份；Bash 跑单机前台简单命令
  - Monitor 实时流式盯日志
- **工具可见性**：
  - 装上插件后默认对模型隐藏 `file_write` 和 `monitor_open`，写入统一走 Edit 和 Write
  - 需要 `after` 自动回滚、追加写或显式传密码时，在插件设置里打开 `showFileWrite` 即可恢复
- **版本要求**：
  - Claude Code 2.1.352 及以上
  - 本服务需在 Claude Code 里命名为 `remote-ssh`，完整使用远端 Monitor 需服务端 0.5.3 及以上
  - 远端目标需为 Linux 主机

路径写法、权限配置与限制见 [claude-plugin/README.md](claude-plugin/README.md)。

## 工具一览

| 工具           | 做什么                                                           | 默认暴露             |
| -------------- | ---------------------------------------------------------------- | -------------------- |
| `exec`       | 跑命令、多机并发、多命令批量执行、容器与 Windows PowerShell 执行 | 是                   |
| `file_write` | 覆盖、追加或局部修改文件，自动备份，支持写后校验失败自动还原     | 是，装插件后默认隐藏 |
| `pipe`       | 主机间内存直传数据，或把本机文件推到主机上                       | 是                   |
| `xui_api`    | 调用远端 x-ui / 3x-ui 面板接口                                   | 否                   |
| `reboot`     | 重启 Linux 或 Windows 主机并等它回来，支持重启进 BIOS            | 否                   |
| `firewall`   | 查看和修改 Linux 主机 nftables 防火墙，失联自动回滚              | 否                   |
| `ssh_port`   | 迁移 Linux 主机 SSH 端口并同步更新本机配置，失联自动回滚         | 否                   |
| `cf_api`     | 从本机调用 Cloudflare API                                        | 否                   |

服务端另外始终注册供插件内部调用的 `monitor_open`，装插件后对模型自动隐藏。

未默认暴露的工具通过 `SSH_MCP_TOOLS` 按需开启

- Claude Code 开场只加载 `exec` 的说明，其余工具用到才加载，可以直接设为 `all`
- Codex 开场全量加载，建议只开用得到的工具。各工具参数与返回格式见 [docs/tools.md](docs/tools.md)。

## 配置

环境变量写在客户端配置的 `env` 里，详细放法见 [docs/tools.md](docs/tools.md)。

| 环境变量                 | 说明                                                                                                                   |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `SSH_MCP_TOOLS`        | 不设时只暴露 `exec`、`file_write`、`pipe`，工具名用`,`分隔，设为`all`暴露所有工具 |
| `SSH_MCP_SUDO_PW_DIR`  | 各主机 sudo 密码文件目录，按主机别名命名，权限需 600                                                                   |
| `SSH_MCP_CF_TOKEN_DIR` | `cf_api` 令牌文件目录，一文件一令牌，权限需 600 或 400                                                               |
| `SSH_MCP_HOST_SHELLS`  | 主机默认 shell，如 `arcwin=powershell`                                                                               |
| `SSH_MCP_ALLOW_POWER`  | 设为 `1` 放开重启、关机等电源命令，不影响 `reboot` 工具                                                            |
| `SSH_MCP_ALLOW_PKG`    | 设为 `1` 放开装包、卸包命令                                                                                          |

## 适用范围

- 主力支持 `~/.ssh/config` 里的 Linux 主机
- Windows 远端主机支持 `exec` 和 `reboot`，原生 Windows 本机客户端未在真机实测。
- 需要交互式终端的操作如 `top`、`vim` 请直接开 ssh。
- 独立直连参数、跳板 `ProxyJump` 关闭复用提醒与安全边界见 [docs/tools.md](docs/tools.md#单次改连接参数) 和 [docs/tools.md](docs/tools.md#危险命令拦截)。

## 许可证

MIT，详见 [LICENSE](LICENSE)。
