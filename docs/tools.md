# 工具说明

工具清单、安装和环境变量在 [README](../README.md)。

## 返回内容

- 每个工具的完整参数用 `npm run call -- --list --json` 查看
- `exec`、`file_write`、`xui_api` 返回的第一行是 `exit=` 加退出码，后面是命令输出；其余工具返回什么见各自一节
- 输出太长时只保留开头和结尾，默认每路输出（标准输出、标准错误各算一路）最多 4000 字符，可用 `max_chars` 调整
- 每路输出最多收 8 MB，再多就只收开头和结尾各 4 MB，结果末尾写明少收了多少字节。要完整的大文件就在主机上先过滤，或用 `pipe` 搬走
- 输出整个是 JSON 时会去掉多余的空白，字符串里的转义写法会统一，数字、重复的键都原样保留

## exec

只传 `host` 和 `cmd` 就是最普通的用法，其余参数可选：

| 参数 | 用途 | 例子 |
|---|---|---|
| `cmds` | 同时跑最多 10 条互不依赖的命令，结果按标签分段，各带退出码；有先后依赖的步骤仍写进一个 `cmd` 用 `&&` 连 | `{"host":"web1","cmds":{"ps":"docker ps","disk":"df -h /"}}` |
| `host` 传数组 | 同一条命令在几台主机上同时跑，每台一段 | `{"host":["web1","web2"],"cmd":"uptime"}` |
| `stdin` | 一段文本作为命令的标准输入，脚本、SQL 不用转义 | `{"host":"web1","cmd":"python3 -","stdin":"print('hi')"}` |
| `container` | 在这个 docker 容器里跑，标准输入照样能传 | `{"host":"web1","container":"app","cmd":"cat /etc/os-release"}` |
| `shell` | `posix`（默认）、`pwsh`（PowerShell 7）或 `powershell`（Windows PowerShell 5.1）；PowerShell 脚本编码后传过去，不怕引号 | `{"host":"win1","shell":"powershell","cmd":"Get-Service sshd"}` |
| `sudo`、`pswd` | 以 root 身份运行，见「以 root 身份运行」 | `{"host":"web1","cmd":"id -un","sudo":true}` |
| `conn` | 这次单独改端口、密钥、地址等连接参数，见「单次改连接参数」 | `{"host":"web1","conn":{"port":2222},"cmd":"uptime"}` |
| `redact` | 默认 `true`，把 `password=`、`token:`、`Bearer …` 这类值换成 `<redacted>`；要看原值时传 `false` | `{"host":"web1","cmd":"cat .env","redact":false}` |
| `timeout` | 秒，默认 60，最多 3600 | |
| `max_chars` | 每路输出上限，默认 4000，其中分段时各段共用，短的段省下的额度让给长的段 | |

- `cmds` 和数组形式的 `host` 可以一起用，一次最多 20 段；同一台主机最多同时开 8 个 ssh 会话，多出的排队。
- `stdin` 只能配 `cmd`，不能和 `cmds` 一起传。
- 同一台主机跑几段、又要用 sudo 密码或 `conn.password` 时，先单独验证一次密码。密码不对就一段都不跑，免得连错几次把账号锁住。

## file_write

不想整份重写时，用 `edits` 代替 `content`：

```json
{"host":"web1","path":"/etc/nginx/nginx.conf","edits":[{"old":"listen 80;","new":"listen 8080;"}]}
```

- 每个 `old` 的内容必须在文件里刚好出现一次，否则工具报错并写明出现了几次，文件不会被改动。要把每一处都换掉，就在这一项里加 `"all": true`。
- 工具在本机算好替换再写回，写之前核对文件在这期间没被改过，然后照常先备份、再整体替换。只支持 1 MB 以内的 UTF-8 文本文件。

下面这些情况直接报错，原文件不变：

| 原因 | 怎么办 |
|---|---|
| 登录用户没权限读要改的文件 | 带 `sudo: true` |
| 登录用户能替换文件，但保留不了原来的属主和属组 | 带 `sudo: true`。Windows 主机不查这一项 |
| 内容传到一半断线，主机没收全 | 重试 |
| 路径是目录，或不是普通文件 | 换成文件路径 |

整份写时用 `mode` 选怎么写：

| `mode` | 做什么 |
|---|---|
| `overwrite`（默认） | 覆盖，先备份旧文件 |
| `create` | 只许新建，文件已经存在就报错，不改动 |
| `append` | 追加到文件末尾 |

写完要接着跑一条命令，比如检查语法再重载服务，就加 `after`：

```json
{"host":"web1","path":"/etc/nginx/nginx.conf","edits":[{"old":"listen 80;","new":"listen 8080;"}],"after":"nginx -t && systemctl reload nginx"}
```

| 情况 | 结果 |
|---|---|
| `after` 退出码是 0 | 命令的输出放进结果 |
| `after` 退出码不是 0 | 放回原文件，原来没有这个文件就删掉新写的，再把命令跑一次让旧内容重新生效，然后报错 |
| `after` 跑了 300 秒还没结束 | 停掉命令，不理会停止信号的也会强制结束，再放回原文件并报错。新内容可能已经被服务加载，要自己检查 |
| 主机没有 GNU `timeout`，如 busybox、macOS | 300 秒的限制不起作用，命令卡住时不会自动放回原文件 |
| `after` 是重启、装包这类危险命令 | 和 `exec` 一样拦下，文件不会被改动 |
| 和 `mode: append` 一起传 | 直接报错，文件不会被改动 |

`expect_sha` 供配套插件 `remote-files` 用：整份覆盖时带上读到那一版的 sha256，文件在这之后被改过就拒绝写入。自己调用时不用传。

改 sshd 配置和防火墙不要用 `after`，登录断掉后它放不回来；换端口用 `ssh_port`，改防火墙用 `firewall`。

## monitor_open

供配套插件 `remote-files` 内部建立远端实时输出流的通道工具。无论 `SSH_MCP_TOOLS` 怎么配置都会随服务注册；在 Claude Code 里由配套插件自动对模型隐藏，模型不要直接调用，运行普通命令请用 `exec`。

| 参数 | 用途 |
|---|---|
| `host` | `~/.ssh/config` 里的单台 Linux/POSIX 主机别名，不支持数组 |
| `cmd` | 要在远端持续运行的单条命令，照常经过危险命令拦截 |
| `sudo` | 可选，以 root 身份运行；不支持 `pswd`，需要密码时从 `SSH_MCP_SUDO_PW_DIR` 读取 |
| `timeout` | 秒，默认 300，可设 1 到 1800 |

- 服务端在本机创建 `0700` 临时目录、`0600` Unix 域套接字和 `0600` 的 32 字节随机十六进制令牌文件，返回 `{ "socket": "...", "tokenFile": "..." }`。客户端连接后在 5 秒内送出单次令牌即可接收流式输出，送出 `cancel <token>\n` 则立即释放名额并清理临时目录。
- 通道建立后等待客户端连接上限为 300 秒，超时未连接自动销毁；全局最多 16 个，等待连接的也算；每台主机最多 4 个，客户端连上、令牌核对通过后才算。连主机也在这之后，连不上、主机没有 GNU `timeout` 或名额已满时，原因以 `[stderr]` 开头送给客户端；服务退出或标准输入关闭时自动终止全部活跃会话。
- 输出经跨 chunk 逐行脱敏后送出，标准错误按 64 KiB 字节上限有界收集并在 UTF-8 字符边界截断，同样逐行脱敏；强制开启脱敏，不提供 `redact: false`。
- 只支持装有 GNU `timeout` 且具备 `setsid` 或无终端 `set -m` 独立进程组能力的 POSIX 主机，拒绝 PowerShell。客户端断开、超时或命令退出时，都会按独立进程组先发 TERM 并留宽限期再发 KILL，清理残留子孙进程。

## pipe

`from` 是来源，`to` 是去处，来源的数据直接流进 `to.cmd` 的标准输入，效果同 `ssh A '…' | ssh B '…'`：

| 来源写法 | 用途 | 例子 |
|---|---|---|
| `{"host","cmd"}` | 取主机上这条命令的输出 | 搬目录：`{"from":{"host":"web1","cmd":"tar -C /etc -cf - nginx"},"to":{"host":"web2","cmd":"tar -C /etc -xf -"}}` |
| `{"file"}` | 读本机文件，二进制也行 | 推脚本：`{"from":{"file":"~/deploy.sh"},"to":{"host":"web1","cmd":"cat > /root/deploy.sh"}}` |

返回的第一行是传输的字节数和 sha256，可以和对端 `sha256sum` 的结果对照；后面是两端各一段，带各自的退出码和输出：

```text
传输 5000000 字节，sha256=f2fdc7cc…
== from web1 exit=0
== to web2 exit=0
```

- 两端各自可带 `sudo`、`pswd`、`conn`，写在 `from` 或 `to` 里面。
- 每次都先重新连一次两端，有一端连不上就不启动任何命令，去处的文件不会被清空。
- 来源送出第一块数据，或者成功结束但没有输出，去处的命令才启动。来源一开始就失败，比如 sudo 密码不对时，去处不运行，文件不变。
- 同一台主机最多同时当 4 次传输的来源，多的排队。
- 来源传到一半才失败时，去处收到的是已经传出的那部分，`cat > 文件` 会留下不完整的文件。
- 去处先结束时，工具会停掉来源。
- `to.cmd` 是 `sh`、`bash -s` 这类从标准输入读脚本的命令时，来源只能是本机文件，脚本先过危险命令检查，最大 1 MB。
- `tar -C 目录` 要求目录已经存在，否则报 `Cannot open: No such file or directory`。去处不确定有没有这个目录时，写成 `mkdir -p 目录 && tar -C 目录 -xf -`。
- 登录 shell 是 Git Bash 的 Windows 主机，命令按 Linux 语法写，路径写 `G:/x` 或 `/g/x`，不要用 cmd 的 `2>nul`、`&`。GNU tar 报错时会把冒号显示成 `\:`，看到 `G\:/x` 不代表路径被转义了。
- 只能往主机上写，不能写到本机。

## reboot

默认不出现，在 `SSH_MCP_TOOLS` 里写上 `reboot` 就能用，写上它就表示允许 agent 重启主机，不用另设 `SSH_MCP_ALLOW_POWER`。`SSH_MCP_ALLOW_POWER` 只管 `exec`、`pipe` 里的重启关机命令，两边互不影响。支持 Linux 和 Windows 主机；Windows 主机指登录 shell 是 Git Bash、cmd 或 PowerShell 的 Windows，服务自动识别，不用另配。

```json
{"host":"web1","sudo":true,"wait":300}
```

普通重启按主机系统分别处理：

- Linux：先读一次 boot_id，在后台发出 `systemctl reboot`，没有 systemctl 时用 `reboot`；每 5 秒重新连一次，boot_id 变了才算重启过、回来了，随后返回大约停机多久、`uptime` 和 `systemctl --failed` 列出的失败服务。
- Windows：用 Windows PowerShell 执行 `shutdown.exe /r /t 5`，5 秒后重启；每 5 秒连一次，读到的开机时长比发出重启后过去的时间还短，就算重启过、回来了，随后返回大约停机多久、开机时间，以及设为自动启动、却没在运行、而且是出错停下的服务。

带 `firmware_setup: true` 时重启进 BIOS/UEFI 设置界面：Linux 先问 systemd 这台机器支不支持，支持才重启；Windows 的重启命令多加 `/fw`。主机一掉线就返回。有没有停在设置界面，要到机器前确认。等待上限也用 `wait`。

| 情况 | 结果 |
|---|---|
| 主机不是 Linux 也不是 Windows，如 macOS | 直接报错，不重启 |
| Linux 非 root 登录且没带 `sudo` | 直接报错，不发重启 |
| Windows 传了 `sudo` 或 `pswd` | 忽略 `sudo` 和 `pswd`，结果里会注明 |
| 到 `wait` 秒 boot_id 一直没变，或 Windows 一直没有重启过的迹象 | 报错，重启命令可能没生效 |
| 到 `wait` 秒主机还连不上 | 报错，可能还在启动，稍后用 `exec` 再看 |
| 带 `firmware_setup: true`，Linux 主机不支持进设置界面 | 直接报错，不重启 |
| 带 `firmware_setup: true`，等待期间主机直接回到了系统 | 报错，主机没停在设置界面 |
| 带 `firmware_setup: true`，到 `wait` 秒主机一直没掉线 | 报错，重启命令可能没生效 |
| 带 `firmware_setup: true`，等待期间登录被拒绝 | 报错，没法确认有没有重启进设置界面 |

- `wait` 默认 300 秒，可设 30 到 900 秒。
- `sudo`、`pswd`、`conn` 的用法同 `exec`。
- 开了 `reboot` 时，服务说明会告诉 agent 重启用它；`exec`、`pipe` 拦下以下命令也会提示改用 `reboot`：Linux 的 `reboot`、`systemctl reboot`、`init 6`、`shutdown -r now`，Windows 的 `shutdown /r` 且 `/t` 不写或不超过 30 秒，以及 PowerShell 里不带参数或只带 `-Force` 的 `Restart-Computer`。
- 开了 `reboot` 时，`exec`、`pipe` 拦下 `systemctl reboot --firmware-setup` 或 `shutdown /r /fw` 会提示改用 `reboot` 并带 `firmware_setup: true`。
- 延时重启如 Linux 的 `shutdown -r +5` 或 Windows `/t` 超过 30 秒，重启别的机器如带 `/m` 的 `shutdown`、带 `-H` 或 `-M` 的 `systemctl`、带别的参数或经管道传入主机名的 `Restart-Computer`，以及取消重启的 `shutdown /a`，仍然照原来的提示拦下。

## firewall

默认不出现，在 `SSH_MCP_TOOLS` 里写上 `firewall` 才能用。只支持用 nftables 的 Linux 主机，只管 `/etc/nftables.conf` 里自己的 `table inet filter`，docker 和 fail2ban 的规则不会动到。

| 传什么 | 做什么 | 例子 |
|---|---|---|
| 只传 `host` | 只看不改：返回规则文件、运行中的规则和文件是否一致、对外监听的端口和进程 | `{"host":"web1","sudo":true}` |
| `edits` | 改其中几处，写法同 `file_write` | `{"host":"web1","sudo":true,"edits":[{"old":"tcp dport 443 accept","new":"tcp dport { 443, 8443 } accept"}]}` |
| `content` | 换成整份规则。主机原来没有防火墙时也用它，装好后设成开机加载 | 规则写法见下面 |

整份规则的开头要先建表再清空自己这张表，不要写 `flush ruleset`：

```text
table inet filter
flush table inet filter
table inet filter {
  chain input {
    type filter hook input priority 0; policy drop;
    ct state established,related accept
    iif lo accept
    meta l4proto { icmp, ipv6-icmp } accept
    tcp dport { 22, 80, 443 } accept
  }
}
```

修改时先让新规则在运行中生效，再从本机重新登录一次，登录成功才写进文件，并设成开机加载。旧文件备份在主机的 `~/ops-backups/<日期>-firewall/`。

| 改的过程中 | 结果 |
|---|---|
| 连得上主机，但重新登录失败 | 立刻还原 |
| 新规则把 SSH 整个挡住 | 主机在 300 秒内自己还原，期间登录不上 |
| 规则写不进文件 | 运行中的规则和文件一起还原 |
| 断网、客户端取消或本机关机 | 主机在 300 秒内自己还原 |
| 还原没做完 | 报错写明原因。一般主机会在 300 秒内再还原一次，过 5 分钟再检查；写着「不会再自动还原」时要马上检查 |
| 规则写好了，开机加载没设成 | 新规则保留，报错写明原因；处理后用 `content` 把现在的整份规则再传一次，会接着设好 |

下面这些情况直接报错，什么都不改：

| 原因 | 怎么办 |
|---|---|
| 运行中的规则和文件不一致 | 多半是有人加了临时规则，重新加载会冲掉它。看报错里的差异，先写进文件或删掉 |
| 新规则有语法错误、动到别的表，或者写了 `flush ruleset` | 改好再试 |
| 新规则开头漏了 `flush table inet filter` | 补上，否则以后重新加载时新旧规则会叠在一起 |
| 规则按网卡名写了 `iif`、`oif`，`lo` 除外 | 改成 `iifname`、`oifname` |
| 规则文件刚被别的操作改过 | 重试一次 |
| 上一次改动还没结束 | 最多等 300 秒再试 |
| 主机启用了 firewalld 或 ufw | 用 `exec` 跑 `firewall-cmd` 或 `ufw` |
| 主机没装 nftables | 先装上 |

- 带 `dynamic` 的集合会自己增加元素，比如按来源限速用的，运行中的规则总和文件对不上，工具改不了。
- 云防火墙和安全组管不到，要在云控制台另外放行。
- docker 用 `-p` 发布的端口不受 `input` 规则限制；要收口就让容器只绑 `127.0.0.1`。
- `sudo`、`pswd` 的用法同 `exec`，不支持 `conn`。

## ssh_port

默认不出现，在 `SSH_MCP_TOOLS` 里写上 `ssh_port` 才能用。只支持用 systemd 的 Linux 主机。换一次端口分两次调用，`port` 和 `retire` 每次只传一个：

| 顺序 | 例子 | 做什么 |
|---|---|---|
| 先加新端口 | `{"host":"web1","port":28437,"sudo":true}` | sshd、防火墙和 fail2ban 加上新端口，从本机登录成功后改本机 `~/.ssh/config`，同一台主机的别名一起改。旧端口仍开着 |
| 再关旧端口 | `{"host":"web1","retire":22,"sudo":true}` | 其他机器和客户端都换到新端口后再调用。关掉旧端口，再按别名登录一次 |

加了新端口又想换回去，就再传一次 `port`，填原来的端口，本机 config 会改回去；然后用 `retire` 关掉新端口。

| 改的过程中 | 结果 |
|---|---|
| 新端口登录不上，或被别的程序占着 | 自动还原成改之前的样子，本机 config 不动 |
| 云防火墙没放行新端口 | 报超时并还原；先去云控制台放行，再重试 |
| 主机启用了 firewalld、ufw 或 SELinux | 工具不改它们。先自己放行新端口，否则会报错并还原 |
| 断网、客户端取消或本机关机 | 主机在 300 秒内自己还原 |
| 还原没做完 | 同 `firewall` |
| 换到一半，另一个客户端把旧端口关了 | 本机 config 留在新端口，报错写明 |
| 主机已经换好，本机 config 没改成 | 新旧端口都开着，报错写明原因；处理后用同样的参数重跑，会接着做完 |

下面这些情况直接报错，什么都不改：

| 原因 | 怎么办 |
|---|---|
| 上一次改动还没结束 | 过 5 分钟再试 |
| 关旧端口时，本机还有别名在用它 | 报错里列出了这些别名，先传 `port` 把它们换到要留下的端口 |
| 别名和别的名字写在同一行 `Host` 里 | 先把它单独写成一段 |
| 别名的端口不是 sshd 自己监听的，前面有转发 | 先核对端口转发 |
| 主机用 `ssh.socket` 启动 sshd | 按报错里的命令换成 `ssh.service` |
| 运行中的防火墙规则和文件不一致 | 同 `firewall` |
| 主机上的配置加起来超过 8 MB | 工具读不全，要手动换端口 |
| 关端口时，`/etc/nftables.conf` 默认拒绝入站，又没有规则单独放行留下的端口 | 重启后会登录不上，先用 `firewall` 加上放行规则再重试 |
| 加端口时，有防火墙规则管着旧端口，工具又改不了 | 报错里列出这些规则，先用 `firewall` 手工加上新端口再重试 |

- 防火墙只改 `/etc/nftables.conf` 里 `table inet filter` 的入站规则，没有 `hook` 的自定义链也算；来源限制照旧，出站和转发规则不动。防火墙暂时没在运行时也照样改文件，免得重启后登录不上。
  - 能改的写法是 `tcp dport 22`、`tcp dport ssh` 和 `tcp dport { 22, 80 }`。端口范围、`vmap`、命名集合和变量改不了。
  - 加端口时，放行和拦截旧端口的规则都加上新端口。
  - 关端口时只从放行规则里去掉旧端口。还管着旧端口的其他规则不动，列在结果里。
- fail2ban 只改 sshd 守着的端口，别的服务不动。端口写在主机的 `/etc/fail2ban/jail.d/zz-mcp-ssh-port.local`，会盖过 `jail.local` 里 sshd 的 `port`；想自己管就删掉这个文件。结果里写的是它实际守着的端口。
- 连着同一个地址、端口和跳板的别名才会一起改。用别的地址连同一台机器的别名要自己改，关旧端口之前先改好。
- 改之前的文件备份在主机和本机的 `~/ops-backups/<日期>-ssh-port/`。
- 其他机器和客户端里写着旧端口的配置要自己改。
- `sudo`、`pswd` 的用法同 `exec`，不支持 `conn`。

## cf_api

默认不出现，在 `SSH_MCP_TOOLS` 里写上 `cf_api` 才能用。请求直接从本机发往 Cloudflare，不经过 ssh。

令牌放在一个目录里，每份令牌一个文件，文件名就是令牌名，再把环境变量 `SSH_MCP_CF_TOKEN_DIR` 设成这个目录：

```sh
mkdir -p ~/.config/remote-ssh-mcp/cloudflare
# 把令牌写进 ~/.config/remote-ssh-mcp/cloudflare/own 之后
chmod 600 ~/.config/remote-ssh-mcp/cloudflare/own
```

```json
{"path":"zones/example.com/dns_records","account":"own"}
```

| 参数 | 用途 |
|---|---|
| `path` | 相对 `/client/v4/` 的路径，可带查询参数；`zones/` 后面可以直接写域名，工具先查出 zone_id 再换进去 |
| `method` | `GET`（默认）、`POST`、`PUT`、`PATCH`、`DELETE` |
| `body` | JSON 请求体 |
| `account` | 用哪份令牌，不传就用服务启动时按名字排第一的那份，之后新增令牌也不会换 |
| `max_chars` | 输出上限，默认 4000 |

- 返回的第一行是 `http=` 加状态码，后面是压成一行、打过码的响应；状态码不是 2xx 或 `success` 为 false 时算出错。
- 令牌文件的组和其他用户有任何权限就拒绝读，要先 `chmod 600`。
- 能读什么、能改什么全看令牌在 Cloudflare 那边给的权限，工具不另加限制。

## 以 root 身份运行

除 `cf_api` 外每个工具都能加 `sudo: true`，整条命令以 root 身份运行。密码按这个顺序取：调用时传了 `pswd` 就用 `pswd`；没传就用这台主机的密码文件；都没有就按免密 sudo 处理。密码一般填登录用户自己的，主机的 sudo 配置里设了 `rootpw` 时才填 root 的密码。

```json
{"host":"web1","cmd":"systemctl restart nginx","sudo":true,"pswd":"<登录用户的密码>"}
```

把环境变量 `SSH_MCP_SUDO_PW_DIR` 设成一个目录，就可以预先存好各主机的密码。每台主机一个文件，文件名就是 `~/.ssh/config` 里的主机别名，内容是这台主机登录用户的 sudo 密码，只写一行，末尾可以有一个换行，文件权限必须是 600 或 400。

```bash
mkdir -p ~/.config/remote-ssh-mcp/sudo && chmod 700 ~/.config/remote-ssh-mcp/sudo
printf '%s\n' '<web1 登录用户的密码>' > ~/.config/remote-ssh-mcp/sudo/web1
chmod 600 ~/.config/remote-ssh-mcp/sudo/web1
```

| 情况 | 结果 |
|---|---|
| 主机的 sudo 免密 | 只传 `sudo: true` 就行，传了 `pswd` 也用不上 |
| 本来就用 root 登录 | 直接运行，主机没装 sudo 也行 |
| sudo 要密码，传了 `pswd` | 用 `pswd` 以 root 身份运行，优先于密码文件 |
| sudo 要密码，没传 `pswd`，有密码文件 | 读取这台主机的密码文件，以 root 身份运行 |
| sudo 要密码，没传 `pswd`，没有密码文件 | 立即失败，提示 agent 请用户把密码存进这个目录，或向用户要密码后带 `pswd` 重试 |
| `pswd` 错了 | 失败，只试一次，不会连错几次把账号锁住 |
| 登录用户只有个别命令免密 | 失败，提示 agent 不带 `sudo: true`，直接在命令里写 `sudo -n <命令>`。`sudo -n -l` 能看到是哪些命令 |
| 密码文件里的密码被 sudo 拒绝 | 调用失败，返回中文提示请用户更新这个文件；服务在这次运行期间停用这个文件，文件改过之后才会再读，免得连错几次把账号锁住 |
| 密码文件权限不是 600 或 400 | 调用时报错并提示 `chmod 600` |
| 非 root 登录，主机没装 sudo | 失败，`exit=127` |

带 sudo 时家目录也换成 root 的，主机上的自动备份随之存进 `/root/ops-backups/`。

- `pswd` 只能和 `sudo: true` 一起传。
- `shell` 是 `pwsh` 或 `powershell` 时不能用 sudo。
- 带 `conn.user` 换了登录用户，或带 `conn.port` 改了端口时，不读密码文件；sudo 要密码时会提示 agent 向用户要密码后带 `pswd` 重试。
- 别名以 `.` 开头或含 `/`、`\` 的主机不读密码文件。
- 密码文件能保证：密码不出现在工具参数、远端命令行和返回结果里，也就不会进 agent 的对话记录。
- 密码文件保证不了：agent 和本服务以同一个系统用户运行，agent 能直接读这个目录里的文件。

## 单次改连接参数

`exec`、`file_write`、`pipe`、`xui_api`、`reboot` 都能加 `conn`，只对这一次调用生效，`~/.ssh/config` 不用改。适合验证改过的端口、换过的密钥，或公网入口不通时改走内网地址：

```json
{"host":"web1","conn":{"hostname":"100.64.0.2"},"cmd":"uptime"}
```

| 字段 | 作用 |
|---|---|
| `port` | 换端口 |
| `user` | 换登录用户 |
| `identity` | 换成本机上的另一把私钥，只用这一把 |
| `jump` | 经跳板连，跳板必须是 config 里的别名 |
| `hostname` | 改连的地址；对端的主机密钥必须和这个别名在 known_hosts 里的记录一致，否则拒绝连接 |
| `password` | 用密码登录，只试一次；和 `identity` 一起传时先试私钥，不行再试密码。第一次连这台机器时自动记下它的主机密钥 |

- 无论是否带 `conn`，每次调用都建立独立连接，不使用也不加入复用主连接，所以换了密钥或密码也能真正验证到。验证私钥时不要同时传 `password`，否则私钥不行也会靠密码登录成功。
- 改 `hostname` 前，这个别名至少要正常连过一次，known_hosts 里有它的记录，否则工具直接拒绝。
- `exec` 带 `conn` 时 `host` 只能写一台。
- 密码登录要求本机 OpenSSH 8.4 或更新。
- 主服务和配套插件的所有目标连接都显式设置 `ControlMaster=no`、`ControlPath=none`、`ControlPersist=no`，并带 `ServerAliveInterval=15`、`ServerAliveCountMax=3` 协议心跳。半开断链约 45 秒后自动断开。
- 如果在 `~/.ssh/config` 给目标主机配置了 `ProxyJump` 跳板，目标连接选项不会自动传给跳板进程。请在跳板别名上也自行关闭 `ControlMaster`。
- 原生 Windows 本机客户端未在真实 Windows 机器上实测。已验证的 Windows 远端执行不代表本机客户端已验证。

## 超时

`exec` 和 `pipe` 的 `timeout` 可设 1 到 3600 秒，默认 60 秒。排队和运行期间每 10 秒向客户端报一次进度，免得长命令被 agent 丢弃。

到点后远端命令会不会真的停下，分为以下情况：

| 情况 | 到点后 |
|---|---|
| 主机有 GNU `timeout`（常见 Linux），或是 Windows 上的 Git Bash、MSYS2、Cygwin | 主机先发 TERM，5 秒后再发 KILL，连同子进程一起停掉，不留进程 |
| 主机没有 GNU `timeout`（busybox、macOS），或其他 Windows 主机上的 PowerShell | 只断开本机的 ssh，远端命令可能继续跑 |
| 用 `container` 在容器里跑 | 停掉的是主机上的 `docker exec`，容器里的进程可能继续跑 |

- 超时会返回停止前已有的输出，并写明实际跑了多久，如 `超时：命令运行 4.5s 后被主机停止（上限 4s，exit=124）`；只断开了 ssh 时会提醒命令可能还在主机上运行。
- 客户端取消调用时工具立即返回，远端命令继续跑，直到主机端 `timeout` 到点。
- 每台主机第一次调用时会多一次探测，判断它属于上表哪种情况。

## 危险命令拦截

下面两类命令默认拦下，工具会提示 agent 让你自己 ssh 上去执行。各用一个环境变量放开：

| 环境变量 | 设为 `1` 才放开的命令 |
|---|---|
| `SSH_MCP_ALLOW_POWER` | 电源类命令：reboot、shutdown、poweroff、halt、`init 0/6`、`systemctl reboot/poweroff/halt`、`systemctl start poweroff.target`、写 `/proc/sysrq-trigger`、`wpeutil reboot` 等，PowerShell 下还有 Restart-Computer、Stop-Computer。命令名不分大小写，`shutdown.exe` 也算。`reboot` 工具不受它影响；开了 `reboot` 时，普通重启和重启进 BIOS 会提示改用它，见「reboot」。 |
| `SSH_MCP_ALLOW_PKG` | 装包类命令：apt / apt-get / aptitude / yum / dnf / apk 的 install、remove、purge、upgrade 等，yum / dnf 的 update、groupinstall、distro-sync 等，`dpkg -i/-r/-P/--configure`（只模拟的 `apt-get -s` 等不拦），以及 Windows 的 choco / winget / scoop 的 install、uninstall、upgrade 和 msiexec /i /x；PowerShell 下还有 Install-Package 等。 |

- 只演示不执行的装包命令放行：apt / apt-get / aptitude 带 `-s`、`--simulate`、`--dry-run`、`--just-print`、`--no-act` 时不拦。只刷新索引的 `apt-get update`、`apk update` 和只查询的 `command -v reboot` 也放行。
- `cmd` 是 `sh`、`bash -s` 这类从标准输入读脚本的命令时，`stdin` 里的脚本同样要过危险命令检查。`pipe` 的去处是这类命令时，来源只能是本机文件，好先检查脚本。

## 安全

- 只连 `~/.ssh/config` 里的主机别名，直接写 IP 或 `user@ip` 会被拒绝。`conn` 的跳板也只能是别名。
- `conn` 改 HostName 时要核对主机密钥，对端必须是这个别名原来那台机器，换成别的机器会被拒绝。
- `conn.password` 不会出现在本机 ssh 的命令行里。
- `pswd` 不会出现在远端的进程列表里，也不会写进主机上的文件。
- `cf_api` 的令牌只在本机读取，工具说明里只列令牌名，令牌本身不会出现在说明和输出里。
- `file_write` 拒绝把 `<redacted>` 写进原本没有它的文件，免得把打码后的内容写回去、覆盖掉真密码。
