# 换端口时 fail2ban 的端口单独写一个文件

`ssh_port` 不改用户的 `jail.local`，只写自己的 `/etc/fail2ban/jail.d/zz-mcp-ssh-port.local`，里面只有 `[sshd]` 的 `port`。直接替换 `jail.local` 里的端口会改到 `[DEFAULT]` 和别的服务；单独一个文件只影响 sshd，删掉就能恢复。

## Consequences

- 这个文件最后加载，会盖过用户以后在 `jail.local` 里给 sshd 写的 `port`，所以工具每次都在结果里写明文件位置。
- 文件会留在用户的主机上。以后要换文件名，得先处理已经写过的旧文件，否则两份会同时生效。
