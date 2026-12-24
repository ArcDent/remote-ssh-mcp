# remote-files

让 Claude Code 自带的 Read、Edit、Write、Bash、Monitor 直接操作 `~/.ssh/config` 里那些主机上的文件与命令，本机不产生副本。写入由 [remote-ssh-mcp](https://github.com/ArcDent/remote-ssh-mcp) 的 `file_write` 完成，覆盖和修改前自动备份到主机的 `~/ops-backups/`；插件默认对模型隐藏 `file_write` 和内部流式通道 `monitor_open`，保留 `exec` 可见，避免模型在 Edit、Write 和 `file_write` 之间摇摆。

## 安装

先装好 remote-ssh-mcp，名字要叫 `remote-ssh`：

```sh
claude mcp add remote-ssh -s user -- npx -y @arcdent/remote-ssh-mcp
```

再装插件，需要 Claude Code 2.1.352 或更新：

```sh
claude plugin install remote-files --marketplace ArcDent/remote-ssh-mcp
```

插件和 `remote-ssh-mcp` 一起更新。更新后重启 Claude Code，让服务也换成新版：旧版服务不会核对文件有没有被别人改过，整份覆盖时可能冲掉别人的改动。

如需在模型里直接调用 `file_write` 的高级参数（如写后自动验证回滚 `after`、追加写 `append`、临时连接 `conn` 或显式 `pswd`），可在插件配置里把 `showFileWrite` 打开，默认关闭。

## 用法

直接说要读写哪台主机的哪个文件或跟踪哪份日志就行，比如「把 web1 上 /etc/nginx/nginx.conf 的端口改成 8080」或「盯着 web1 的 /var/log/nginx/error.log」。Claude 会自己换成下面的路径，你也可以直接写。会话一开场，插件就把这些路径和 remote-ssh 各工具的用途告诉模型，你的 `CLAUDE.md` 里不用再写。

| 情况 | 路径 |
|---|---|
| 登录用户能读写的文件或目录 | `/ssh/web1/srv/app/config.yml` |
| 要 root 权限的文件或目录 | `/ssh-sudo/web1/etc/nginx/nginx.conf` |

| 操作 | 效果 |
|---|---|
| Read 文本 | 带行号，一次最多约 95 KB，长文件分段读；密码、token 默认打码 |
| Read 图片 | 支持 png、jpg、gif、webp，最大 3 MiB，PNG 边长最多 8000；不支持 `/ssh-sudo/`，登录用户读不到的图片要先复制出来 |
| Read PDF | 最大 2 MiB，校 `%PDF-` 魔数，不支持 `/ssh-sudo/`；Claude 主会话未传 `pages` 时返回原生 PDF 块，传 `pages` 最多 20 页、子代理或非 Claude 模型时经远端 `pdftotext` 提取纯文本并默认打码 |
| Read `.ipynb` | 最大 2 MiB，支持 `/ssh-sudo/`，经远端 `python3` 提取纯文本单元格与输出并默认打码，按单元格分页，省略富媒体输出；只读 |
| Edit | 只改其中几处，支持 `replace_all`，文件最大 1 MB；拒绝改写远端 PDF 与 `.ipynb` |
| Write | 新建文件，或整份覆盖这次会话里读全过或刚写过的文件，之后被别的途径改过就拒绝，要重新读全；主会话和子代理各算各的；拒绝覆盖远端 PDF 与 `.ipynb` |
| Bash | 前台单机简单命令，支持 `cd /ssh/<别名>/<目录> && <命令>` 或受限静态查看 `ls`、`head`、`tail`；工作目录不跨调用保留，复杂命令和后台任务请用 `exec` |
| Monitor | 实时流式跟踪远端日志 `tail -F /ssh/<别名>/...` 或单机目录下的命令和 `while`/`until` 轮询，后面可以接管道过滤；经 `monitor_open` 私有套接字通道逐行打码返回，停止或超时时按独立进程组停掉远端进程 |

对话记录里显示的就是 Edit、Write 和改动内容，行号从 1 数起，不是文件里的真实行号。确认框里写入显示的是 `remote-ssh` 的 `file_write`，远端 Bash 依次过内置 Bash 与 `exec` 权限，远端 Monitor 先对原命令过内置权限检查再申请 `monitor_open`。

## 权限

读按 Read 的路径规则确认，写按 `file_write` 确认，`Edit(//ssh/…)` 这类规则管不到远端写入。远端 Bash 和 Monitor 会先保留原命令在内置规则里的拒绝与确认判断，放行后再分别经 `exec` 和 `monitor_open` 执行，即便放行了 `Bash(node *)`，需要确认的远端 Monitor 也不会绕过确认框。用 root 登录的主机，普通路径就能读到所有文件，放行前想清楚。想少确认几次，就在 `~/.claude/settings.json` 里写，比如普通读取直接放行，要 root 的读取和所有写入仍然先问：

```json
{
  "permissions": {
    "allow": ["Read(//ssh/**)"],
    "ask": ["Read(//ssh-sudo/**)", "mcp__remote-ssh__file_write"]
  }
}
```

## 限制

- Grep、Glob、WebFetch 不认 `/ssh/` 路径，远端搜索用 `exec` 跑 `grep`、`find`。
- 远端 `.pdf` 和 `.ipynb` 只读，不支持 `Edit`、`Write` 和 `NotebookEdit`；PDF 分页或纯文本回退需要远端装有 `pdftotext`，`.ipynb` 需要远端装有 `python3`。
- 远端 Bash 只支持前台单行简单命令，不支持后台运行、禁用沙箱、管道、重定向、超过 600 秒超时或跨调用保留目录；复杂命令、多机并发或自定义连接参数 `conn` 请直接用 `exec`。
- 远端 Monitor 仅支持装有 GNU `timeout` 且具备 `setsid` 或支持无终端 `set -m` 的 Linux/POSIX 主机，单机最多 4 个、全局最多 16 个会话，等待确认超时 5 分钟，不支持直接传 `pswd`（需要密码时先配置 `SSH_MCP_SUDO_PW_DIR`）。
- 本机只在 macOS 上和 Claude Code 2.1.352、2.1.353 实测过。
- 确认写入时，选 Yes 再按 Tab 附带的留言，模型收不到，选 No 附带的能收到。要补充要求就用 No，或者直接发消息。
- `/rewind` 不会还原主机上的文件，要还原就用主机上 `~/ops-backups/` 里的备份。
- 读出来有内容被打码的文件，或者不是 UTF-8 编码的文件，不能用 Write 整份覆盖。前一种用 Edit 改其中几处，后一种用 `exec` 处理。
- sudo 要密码的主机，先按 [docs/tools.md](../docs/tools.md#以-root-身份运行) 存好密码，`/ssh-sudo/` 才能用。
- 一行就超过 95 KB 的文本文件读不了，用 `exec` 取其中一段。
- Edit 时，原文会经过本机 remote-ssh-mcp 进程的内存，不写到磁盘。读到的内容和其他工具的结果一样，会留在本机的会话记录里。

## 开发

```sh
claude plugin validate claude-plugin
claude plugin test claude-plugin
claude --plugin-dir ./claude-plugin
```
