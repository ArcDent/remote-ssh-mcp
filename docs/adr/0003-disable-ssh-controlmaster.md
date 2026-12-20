# 彻底停用目标 SSH 连接复用，改用独立直连加协议心跳

实测发现开启 `ControlMaster` 连接复用后，Windows 侧 OpenSSH 的从通道会偶发假死，而且本机休眠或远端周期重启后还会留下几分钟的僵尸套接字，让后续调用持续卡住。因此主服务与配套插件的所有目标 SSH 连接统一改为每次独立直连，显式传入 `ControlMaster=no`、`ControlPath=none`、`ControlPersist=no` 压过用户配置里的复用设置，同时加上 `ServerAliveInterval=15`、`ServerAliveCountMax=3` 和 `ConnectionAttempts=1`，靠协议心跳在约 45 至 60 秒内断开半开断链；原本用来保护单连接会话上限的 `Gate(8)` 保留下来，继续控制并发认证连接数以防触发远端 sshd `MaxStartups` 丢包。没有保留可选复用开关或自动清理 `~/.ssh/mcp-*` 旧套接字，以免留下难排查的隐性状态和误删外部会话文件；`ProxyJump` 跳板进程不继承目标参数，由用户在跳板别名配置里自行关闭复用。
