# remote-files

让 Claude Code 自带的 Read、Edit、Write 直接读写 `~/.ssh/config` 里那些主机上的文件，本机不产生副本。写入由 [remote-ssh-mcp](https://github.com/ArcDent/remote-ssh-mcp) 的 `file_write` 完成，覆盖和修改前自动备份到主机的 `~/ops-backups/`。

## 安装

先装好 remote-ssh-mcp。版本要在 0.4.0 之后，名字要叫 `remote-ssh`：

```sh
claude mcp add remote-ssh -s user -- npx -y @arcdent/remote-ssh-mcp
```

再装插件，需要 Claude Code 2.1.352 或更新：

```sh
claude plugin install remote-files --marketplace ArcDent/remote-ssh-mcp
```

## 用法

直接说要改哪台主机的哪个文件就行，比如「把 web1 上 /etc/nginx/nginx.conf 的端口改成 8080」。Claude 会自己换成下面的路径，你也可以直接写。会话一开场，插件就把这些路径和 remote-ssh 各工具的用途告诉模型，你的 `CLAUDE.md` 里不用再写。

| 情况 | 路径 |
|---|---|
| 登录用户能读写的文件 | `/ssh/web1/srv/app/config.yml` |
| 要 root 权限的文件 | `/ssh-sudo/web1/etc/nginx/nginx.conf` |

| 操作 | 效果 |
|---|---|
| Read 文本 | 带行号，一次最多约 95 KB，长文件分段读；密码、token 默认打码 |
| Read 图片 | 支持 png、jpg、gif、webp，最大 3 MB，PNG 边长最多 8000；登录用户读不到的图片要先复制出来 |
| Edit | 只改其中几处，支持 `replace_all`，文件最大 1 MB |
| Write | 新建文件，或整份覆盖这次会话里读全过、写过的文件；没读全的已有文件会被拒绝 |

对话记录里显示的就是 Edit、Write 和改动内容，行号从 1 数起，不是文件里的真实行号。确认框里显示的是 `remote-ssh` 的 `file_write`，能看到主机、路径和改动内容。

## 权限

读按 Read 的路径规则确认，写按 `file_write` 确认，`Edit(//ssh/…)` 这类规则管不到远端写入。用 root 登录的主机，普通路径就能读到所有文件，放行前想清楚。想少确认几次，就在 `~/.claude/settings.json` 里写，比如普通读取直接放行，要 root 的读取和所有写入仍然先问：

```json
{
  "permissions": {
    "allow": ["Read(//ssh/**)"],
    "ask": ["Read(//ssh-sudo/**)", "mcp__remote-ssh__file_write"]
  }
}
```

## 限制

- Grep、Glob 不认这种路径，搜索用 `exec` 跑 `grep`、`find`。
- 只支持 Linux 主机和 Claude Code。本机只在 macOS 上试过。
- 确认写入时，选 Yes 再按 Tab 附带的留言，模型收不到，选 No 附带的能收到。要补充要求就用 No，或者直接发消息。
- `/rewind` 不会还原主机上的文件，要还原就用主机上 `~/ops-backups/` 里的备份。
- 读出来有内容被打码的文件，或者不是 UTF-8 编码的文件，不能用 Write 整份覆盖。前一种用 Edit 改其中几处，后一种用 `exec` 处理。
- sudo 要密码的主机，先按 [docs/tools.md](../docs/tools.md#以-root-身份运行) 存好密码，`/ssh-sudo/` 才能用。
- 一行就超过 95 KB 的文件读不了，用 `exec` 取其中一段。
- Edit 时，原文会经过本机 remote-ssh-mcp 进程的内存，不写到磁盘。读到的内容和其他工具的结果一样，会留在本机的会话记录里。

## 开发

```sh
claude plugin validate claude-plugin
claude plugin test claude-plugin
claude --plugin-dir ./claude-plugin
```
