# 插件隐藏 file_write，并用私有套接字通道承接远端 Monitor

Claude Code 装上 `remote-files` 以后，模型同时看到内置的 Edit、Write 和 MCP 的 `file_write` 容易来回切换，所以插件改用 `tool.offer` 默认隐藏 `file_write`，同时把它完整留在服务端，供其他 MCP 客户端、插件内部转发以及打开 `showFileWrite` 开关后需要 `after`、`append`、`conn` 或 `pswd` 的场景使用。没有一并隐藏 `exec`，因为多机并发、`cmds` 批量命令、自定义连接参数、容器执行和关闭脱敏都无法通过 `/ssh/` 路径表达。

远端 `Read` 在原有文本与图片之上补齐了 2 MiB 以内的 PDF 和 `.ipynb`：PDF 拒绝 `/ssh-sudo/`，Claude 主会话无分页时走原生 PDF 块，带分页或非 Claude 模型回退远端 `pdftotext` 提取纯文本；`.ipynb` 经 `exec` 运行固定只读 Python 3 脚本，直接复用提权和默认脱敏，且禁止直接写回远端 PDF 和 `.ipynb`。

远端 `Bash` 只接管单机前台简单命令，把校验和执行拆在 `tool.call` 与 `tool.run` 两步，先让 Claude Code 原生权限和拒绝规则生效，再经 `exec` 执行，避免绕过权限或制造二次确认。远端 `Monitor` 没有在插件里改写命令去跑裸 `ssh`，因为那会丢掉服务端的危险命令拦截、脱敏、并发限流和断线清理；改为在服务端注册受控内部工具 `monitor_open`，用单次令牌保护的私有 Unix 套接字把逐行脱敏后的远端流交给插件自带的只读接收脚本 `scripts/monitor-recv.mjs`，同时在 `tool.call` 与 `tool.check` 里保留原命令的拒绝与确认规则，不让 `Bash(node *)` 放行规则架空确认。
