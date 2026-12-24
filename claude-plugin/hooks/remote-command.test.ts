import type { ToolCallResult } from 'claude-code'
import { expect, test } from 'claude-code/testing'
import { parseBashRemote, parseMonitorRemote } from './remote-command.ts'

const bash = { tool: 'Bash', command: 'cd /ssh-sudo/web/srv && rg test', agentId: 'sub' } as const
const monitor = { tool: 'Monitor', command: 'tail -F /ssh/web/var/log/app', description: '日志', timeout_ms: 300000 } as const
const open = 'mcp__remote-ssh__monitor_open'

test('Bash 只转发 cd 后的单条命令，或静态查看命令', () => {
  for (const [command, cmd] of [
    ['cd "/ssh/web/a b" && rg "a b"', `cd '/a b' && rg "a b"`],
    ["cd '/ssh/web/srv' && git status", "cd '/srv' && git status"],
    [`ls -lah --color=auto "/ssh/web/a'b"`, "ls -lah --color=auto '/a'\\''b'"],
    ['head -n 12 /ssh/web/log', "head -n 12 '/log'"],
    ['tail --lines=20 -- /ssh/web/log', "tail --lines=20 -- '/log'"],
    ['cd /ssh/web/app && tail -- -file', "cd '/app' && tail -- -file"],
    ['cd /ssh/web/app && tail "report -final.log"', `cd '/app' && tail "report -final.log"`],
    ['cd /ssh/web/app && tail -- -F', "cd '/app' && tail -- -F"],
    ['cd /ssh/web/app && tail "--" -F', `cd '/app' && tail "--" -F`],
    ['cd /ssh/web/app && tail report\\ -final.log', "cd '/app' && tail report\\ -final.log"],
    ['ls "/ssh/web/a # b"', "ls '/a # b'"],
    ['ls /ssh/web/a#b # /ssh/other/b', "ls '/a#b'"],
    ['cd /ssh/web/app && tail -- -file # -F', "cd '/app' && tail -- -file"],
    ['cd /ssh/web/app && echo a\\ #b', "cd '/app' && echo a\\ #b"],
  ] as const) expect(parseBashRemote(command)).toEqual({ kind: 'remote', host: 'web', sudo: false, cmd })
  expect(parseBashRemote('ls /ssh-sudo/a.b_1-c/')).toEqual({ kind: 'remote', host: 'a.b_1-c', sudo: true, cmd: "ls '/'" })
  for (const parse of [parseBashRemote, parseMonitorRemote]) {
    expect(parse('cd -- /ssh/web/app && pwd')).toEqual({ kind: 'remote', host: 'web', sudo: false, cmd: "cd '/app' && pwd" })
    expect(parse('cd -- /ssh-sudo/web/app && ls')).toEqual({ kind: 'remote', host: 'web', sudo: true, cmd: "cd '/app' && ls" })
    expect(parse('cd -- "/ssh/web/a b" && ls')).toMatchObject({ kind: 'remote', cmd: "cd '/a b' && ls" })
  }
})

test('直接指定路径和先 cd 时，GNU tail 的跟踪参数都要用 Monitor，复杂选项都拒绝', () => {
  const commands = (flags: string) => [
    [`tail ${flags} /ssh/web/log`, `tail ${flags} '/log'`],
    [`cd /ssh/web/logs && tail ${flags} app.log`, `cd '/logs' && tail ${flags} app.log`],
  ] as const
  for (const flags of ['-100f', '-10f', '-10cf', '-10lf', '-10bf', '-cf', '-lf', '-bf', '-fn 2', '-Fn0', '-Fc 50',
    '-fqn1', '-fvzn1', '-qF', '-fq', '-Fv', '-qvzf', '--f', '--fo', '--fol', '--foll', '--follo',
    '--f=name', '--follow=descriptor', '-10cf --']) {
    for (const [command, cmd] of commands(flags)) {
      expect(parseBashRemote(command)).toEqual({ kind: 'deny', reason: '远端 tail 持续跟踪请改用 Monitor。' })
      expect(parseMonitorRemote(command)).toEqual({ kind: 'remote', host: 'web', sudo: false, cmd })
    }
  }
  for (const flags of ['-f --pid=1', '--follow=bad', '-s 1 -f', '-n -f']) {
    for (const [command] of commands(flags)) {
      for (const parse of [parseBashRemote, parseMonitorRemote]) {
        expect(parse(command)).toMatchObject({ kind: 'deny', reason: '远端命令只支持单台主机、单个静态路径和单行简单命令，复杂命令请用 exec。' })
      }
    }
  }
  // 直接路径与 cd 后都还原静态选项上的引号和转义。
  for (const quoted of ['"-f"', "'-F'", '\\--follow', '"-"f']) {
    expect(parseBashRemote(`tail ${quoted} /ssh/web/log`)).toEqual({ kind: 'deny', reason: '远端 tail 持续跟踪请改用 Monitor。' })
    expect(parseMonitorRemote(`tail ${quoted} /ssh/web/log`).kind).toBe('remote')
  }
  expect(parseBashRemote('tail "-n" "2" /ssh/web/log')).toEqual({ kind: 'remote', host: 'web', sudo: false, cmd: "tail -n 2 '/log'" })
  expect(parseBashRemote('tail -100kf /ssh/web/log').kind).toBe('deny')
  expect(parseBashRemote('tail +50F /ssh/web/log').kind).toBe('deny')
})

test('远端 Monitor 转发管道，把每段都改成逐行输出，Bash 仍拒绝', () => {
  for (const [command, cmd, sudo] of [
    ['tail -F /ssh/web2/var/log/app/worker.log | grep --line-buffered ERROR',
      "tail -F '/var/log/app/worker.log' | stdbuf -oL grep --line-buffered ERROR", false],
    ["tail -F /ssh/web2/var/log/app/worker.log 2>&1 | grep -E 'ERROR|^tail: |No such file'",
      "tail -F '/var/log/app/worker.log' 2>&1 | stdbuf -oL grep -E 'ERROR|^tail: |No such file'", false],
    ['tail -F /ssh/web2/var/log/app/worker.log -n 0 | grep ERROR | cut -c1-200',
      "tail -F -n 0 '/var/log/app/worker.log' | stdbuf -oL grep ERROR | stdbuf -oL cut -c1-200", false],
    ["tail -F /ssh/web2/var/log/app/worker.log 2>&1 | awk '/ERROR|FATAL/ {n=4} n>0 {print $0; fflush(); n--}'",
      "tail -F '/var/log/app/worker.log' 2>&1 | awk -W interactive '/ERROR|FATAL/ {n=4} n>0 {print $0; fflush(); n--}'", false],
    ['cd /ssh-sudo/web2/var/log && journalctl -fu nginx | grep -i error',
      "cd '/var/log' && journalctl -fu nginx | stdbuf -oL grep -i error", true],
    [String.raw`tail -F "/ssh/web2/a b" 2>/dev/null |egrep "err| grep warn" | fgrep a\|grep | uniq`,
      String.raw`tail -F '/a b' 2>/dev/null |stdbuf -oL egrep "err| grep warn" | stdbuf -oL fgrep a\|grep | stdbuf -oL uniq`, false],
  ] as const) {
    expect(parseMonitorRemote(command)).toEqual({ kind: 'remote', host: 'web2', sudo, cmd })
    expect(parseBashRemote(command).kind).toBe('deny')
  }
  expect(parseMonitorRemote('tail -F /ssh/web/log -n 0')).toEqual({ kind: 'remote', host: 'web', sudo: false, cmd: "tail -F -n 0 '/log'" })
})

test('远端 Monitor 不检查管道右侧，仍拒绝多行命令，本机管道留在本机', async ($, on) => {
  const invalid = '远端命令只支持单台主机、单个静态路径和单行简单命令，复杂命令请用 exec。'
  on('tool.call', { tool: 'Bash' }, () => ({ deny: '本机' }))
  for (const command of [
    'tail -F /ssh/web/log | grep err', 'cd /ssh/web/dir && tail -F app.log | grep err',
    'tail -F /ssh-sudo/web/log | grep err | head', 'cd -- "/ssh/web/a b" && tail -F app.log | grep err',
    'tail -F /ssh/web/log | grep ">"', "tail -F /ssh/web/log | grep '<err>'",
    "tail -F /ssh/web/log | grep '$(echo err)'",
    'cd /ssh/a/d && pwd | cat', 'cd /ssh/a/d && echo a || pwd', 'tail -F /ssh/a/log | cat',
    ...['|| grep err', '||| grep err', '| grep err > out', '| grep `echo err`', '| grep $(echo err)',
      '| grep "$(echo err)"', '| grep "`echo err`"', '| grep "err'].map(rest => `tail -F /ssh/web/log ${rest}`),
  ]) {
    expect(parseMonitorRemote(command).kind).toBe('remote')
    expect(parseBashRemote(command)).toEqual({ kind: 'deny', reason: invalid })
    expect((await $.tool.call({ ...bash, command })).deny).toBe(invalid)
  }
  for (const command of [
    'tail -F "/ssh/web/a|b"', 'cd /ssh/web/logs && grep -E "err|warn" app.log',
    "cd /ssh/web/logs && grep 'err|warn' app.log", String.raw`cd /ssh/web/logs && tail -F a\|b`,
    'tail -F /ssh/web/log | grep err\n', 'tail -F /ssh/web/log | grep err\0',
  ]) expect(parseMonitorRemote(command)).toEqual({ kind: 'deny', reason: invalid })
  expect(parseMonitorRemote('tail -F /var/log/app | grep err')).toEqual({ kind: 'local' })
})

test('Monitor 的 tail 从虚拟路径重定向读入时拒绝，不交给本机', () => {
  for (const command of ['tail -f </ssh/web/log', '# 看日志\ntail -f < /ssh/web/log']) {
    expect(parseMonitorRemote(command)).toMatchObject({ kind: 'deny', reason: expect.stringContaining('虚拟路径') })
  }
  expect(parseMonitorRemote('tail -f < /var/log/app')).toEqual({ kind: 'local' })
})

test('tail 的普通行数和 -- 后的文件名不触发跟踪', () => {
  for (const args of ['-100 app.log', '+100 app.log', '-- -100f', '-- -10cf', '-- --foll']) {
    const command = `cd /ssh/web/var/log && tail ${args}`
    for (const parse of [parseBashRemote, parseMonitorRemote]) {
      expect(parse(command)).toMatchObject({ kind: 'remote', cmd: `cd '/var/log' && tail ${args}` })
    }
  }
  for (const parse of [parseBashRemote, parseMonitorRemote]) {
    expect(parse('tail -- -10cf /ssh/web/log').kind).toBe('deny')
  }
})

test('绝对路径和 env 前缀后的 tail 也区分跟踪参数和文件名', () => {
  for (const tail of ['/usr/bin/tail', 'env LC_ALL=C tail', 'env A=1 B=2 /bin/tail']) {
    for (const [command, cmd] of [
      [`cd /ssh/web/logs && ${tail} -F app.log`, `cd '/logs' && ${tail} -F app.log`],
      [`${tail} -f /ssh/web/log`, `${tail} -f '/log'`],
    ] as const) {
      expect(parseBashRemote(command)).toEqual({ kind: 'deny', reason: '远端 tail 持续跟踪请改用 Monitor。' })
      expect(parseMonitorRemote(command)).toMatchObject({ kind: 'remote', cmd })
    }
    expect(parseBashRemote(`cd /ssh/web/logs && ${tail} -- -F`).kind).toBe('remote')
    expect(parseBashRemote(`${tail} -F /tmp/log`).kind).toBe('local')
  }
})

test('Monitor 跳过开头的整行注释，续行拆开的远端路径不能在本机运行', () => {
  const command = ' # 注释\n# /ssh/other/app\ntail -F /ssh/web/log'
  expect(parseMonitorRemote(command)).toEqual({ kind: 'remote', host: 'web', sudo: false, cmd: "tail -F '/log'" })
  expect(parseBashRemote(command).kind).toBe('local')
  for (const path of ['/ss\\\nh/web/log', '/ssh/we\\\nb/log', '/ssh-sudo/\\\nweb/log']) {
    expect(parseMonitorRemote(`tail -F ${path}`).kind).toBe('deny')
    expect(parseMonitorRemote(`while :; do echo '${path}'; sleep 1; done`).kind).toBe('local')
  }
})

test('本机命令、测试脚本、引号、JSON 和 heredoc 里的路径不触发路由', async ($, on) => {
  on('tool.call', { tool: ['Bash', 'Monitor'] }, ($, e) => ({ deny: e.command! }))
  for (const command of [
    `printf '%s' 'cd /ssh/web/a && whoami'`, `echo '{"command":"ls /ssh/web/a"}'`,
    `cat <<'EOF'\ntail -f /ssh/web/file\nEOF`, `node -e "test('cd /ssh/a/d && ls')"`,
    `python3 - <<'PY'\nprint('/ssh/a/b')\nPY`, 'cd ./claude-plugin && rg /ssh/ hooks',
    'ls /tmp && echo /ssh/web/a', 'head -n 3 ./file', 'tail -f /var/log/log',
    'ls /tmp # /ssh/web/a', 'tail -f /var/log/app # /ssh/web/log', 'ls #note /ssh/web/a',
    'cd -P /tmp && echo /ssh/web/a', 'cd -- /tmp # /ssh/web/app',
    'find /ssh/web/a', 'rg abc /ssh/web/a', 'grep /ssh/web/a local', 'cat /ssh/web/a',
    'while true; do date; sleep 1; done', 'while :; do date # /ssh/web/a; sleep 1; done',
    'last=0\nwhile :; do sleep 1; done', 'until test -f /tmp/done; do sleep 1; done',
    `while :; do echo "/ssh-sudo/web/a"; sleep 1; done`,
    'while :; do echo "\\$HOME /ssh/web/a"; sleep 1; done',
    `\n# /ssh/web/a\nwhile :; do printf '%s\\n' '/ssh/web/a'; sleep 1; done`,
    `last=0\ncat <<'EOF'\n/ssh/web/a\nEOF\nwhile :; do sleep 1; done`,
    'while :; do cat <<-EOF\n\t/ssh-sudo/web/a\n\tEOF\nsleep 1; done',
    `until printf '%s' '/ssh/web/a'; do sleep 1; done`,
    `while :; do cat <<A <<'B'\n/ssh/web/a\nA\n/ssh-sudo/web/b\nB\nsleep 1; done`,
    'while :; do cat /ssh/bad:name/a /ssh/-bad/a x/ssh/web/a; sleep 1; done',
  ]) {
    expect(parseBashRemote(command)).toEqual({ kind: 'local' })
    expect(parseMonitorRemote(command)).toEqual({ kind: 'local' })
    expect(await $.tool.call({ ...bash, command })).toEqual({ deny: command })
    expect(await $.tool.call({ ...monitor, command })).toEqual({ deny: command })
  }
})

test('Monitor 拒绝把虚拟路径当本机文件的循环或赋值，Bash 保持本机行为', async ($, on) => {
  let local = 0
  on('tool.call', { tool: 'Monitor' }, () => { local++; return { deny: '本机' } })
  const reason = '/ssh/ 和 /ssh-sudo/ 是虚拟路径，不是本机挂载目录。远端 Monitor 只能以 tail -F /ssh/<别名>/<路径> 或 cd /ssh/<别名>/<目录> && <命令或简单 while/until 轮询> 开头，复杂脚本请改用 exec。'
  for (const command of [
    'last=0\nwhile :; do [ -f /ssh/web/log ]; done',
    'while true; do cat /ssh/web/log; sleep 1; done',
    'while :; do wc -l </ssh/web/logs/log; sleep 1; done',
    'while :; do cat /ssh/we\\\nb/log; sleep 1; done',
    'until [ -f /ssh-sudo/web/done ]; do sleep 1; done',
    'LOG=/ssh/web/var/log/app.log\nwhile :; do tail -n 1 "$LOG"; sleep 1; done',
    ` \n# /ssh/other/comment\n  while :; do cat "/ssh-sudo/a.b_1-c/log"; sleep 1; done`,
    `until; cat '/ssh/web/log'`,
    `while :; do echo "$(cat '/ssh/web/log')"; sleep 1; done`,
    `while :; do echo 'ready' > "/ssh/web/log"; sleep 1; done`,
    `last=0\ncat <<'#EOF'\n/ssh/other/text\n#EOF\nwhile :; do cat /ssh/web/log; sleep 1; done`,
    `last=0\ncat <<'EOF'\n/ssh/other/text\nEOF\nwhile :; do cat /ssh/web/log; sleep 1; done`,
  ]) {
    expect(parseBashRemote(command)).toEqual({ kind: 'local' })
    expect(parseMonitorRemote(command)).toEqual({ kind: 'deny', reason })
    expect((await $.tool.call({ ...monitor, command })).deny).toBe(reason)
  }
  expect(local).toBe(0)
})

test('远端开头但语法不支持时直接拒绝，不交给本机', async ($, on) => {
  let local = 0
  on('tool.call', { tool: ['Bash', 'Monitor'] }, () => { local++; return { deny: '本机' } })
  for (const command of [
    'cd /ssh/web/d', 'cd /ssh/web/d &&', 'cd /ssh/bad:name/a && pwd', 'cd /ssh/-bad/a && pwd',
    'cd -P /ssh/web/app && pwd', 'cd -L /ssh/web/app && tail -F x', 'cd -P -- "/ssh-sudo/web/app" && pwd',
    'cd /ssh/a/../d && pwd', 'cd /ssh/a/$HOME && pwd', 'cd "/ssh/a/d && pwd',
    'cd /ssh/a/d && ls /ssh/b/x', 'cd /ssh/a/d && tail /ssh-sudo/a/x', 'cd /ssh/a/x;pwd && ls',
    ...['echo a; pwd', 'pwd &', 'pwd && ls', 'echo a > x', 'cat < y',
      'echo `pwd`', 'echo $(pwd)', 'pwd\nls', 'echo "a', "echo 'a", 'cat <<EOF\nx\nEOF'].map(s => `cd /ssh/a/d && ${s}`),
    'tail -F /ssh/web/a /ssh/web/b | grep a', 'tail -n 5 /ssh/web/log | grep a',
    'tail -f /ssh/a/log /ssh-sudo/a/b', 'tail -f /ssh/b@d/log',
  ]) {
    expect([command, parseBashRemote(command).kind]).toEqual([command, 'deny'])
    expect([command, parseMonitorRemote(command).kind]).toEqual([command, 'deny'])
    expect((await $.tool.call({ ...bash, command })).deny).toBeDefined()
    expect((await $.tool.call({ ...monitor, command })).deny).toBeDefined()
  }
  for (const command of ['ls /ssh/a/x /ssh/b/y', 'ls /ssh/a/x;pwd', 'ls /ssh/a/x > out', 'head /ssh/a/x | cat',
    'ls /ssh/a/*', 'ls /ssh/a/a/../b', 'head $(pwd) /ssh/web/log', 'head -n "$(pwd)" /ssh/web/log',
    'ls /ssh/a/x\nls', 'head -n nope /ssh/a/b']) {
    expect([command, parseBashRemote(command).kind]).toEqual([command, 'deny'])
  }
  for (const flag of ['-f', '-F', '--follow', '--follow=name', '-qf', '-Fq']) {
    expect((await $.tool.call({ ...bash, command: `tail ${flag} /ssh/web/log` })).deny).toContain('Monitor')
  }
  for (const flag of ['"-F"', "'-f'", '\\--follow', '"-"F']) {
    expect((await $.tool.call({ ...bash, command: `cd /ssh/web/app && tail ${flag} app.log` })).deny).toContain('Monitor')
  }
  expect((await $.tool.call({ ...bash, command: 'cd /ssh/web/d' })).deny).toContain('不跨调用')
  for (const extra of [{ run_in_background: true }, { dangerouslyDisableSandbox: true }, ...[0, -1, 600001, NaN, Infinity].map(timeout => ({ timeout }))]) {
    expect((await $.tool.call({ ...bash, ...extra })).deny).toContain('exec')
  }
  expect(local).toBe(0)
})

test('真实的 ssh 子目录不算第二个远端参数，Bash 执行阶段仍拒绝跨主机命令', async ($, on) => {
  for (const [command, sudo, cmd] of [
    ['ls /ssh/web/etc/ssh/sshd_config', false, "ls '/etc/ssh/sshd_config'"],
    ['head -n 20 /ssh-sudo/web/etc/ssh/sshd_config', true, "head -n 20 '/etc/ssh/sshd_config'"],
    ['cd /ssh-sudo/web/etc/ssh/sshd_config.d && ls', true, "cd '/etc/ssh/sshd_config.d' && ls"],
    ['cd /ssh-sudo/web/etc && grep Port /etc/ssh/sshd_config', true, "cd '/etc' && grep Port /etc/ssh/sshd_config"],
  ] as const) expect(parseBashRemote(command)).toEqual({ kind: 'remote', host: 'web', sudo, cmd })
  expect(parseMonitorRemote('tail -F /ssh-sudo/web/var/log/ssh/audit.log')).toEqual({
    kind: 'remote', host: 'web', sudo: true, cmd: "tail -F '/var/log/ssh/audit.log'",
  })
  let local = 0
  on('tool.run', { tool: 'Bash' }, () => { local++; return { deny: '本机' } })
  for (const rest of ['cat /ssh/other/etc/hosts', 'echo /ssh/other/a', 'cat "/ssh-sudo/other/a"', 'ls --file=/ssh/b/c', 'ls | cat']) {
    const command = `cd /ssh/web/srv && ${rest}`
    expect(parseBashRemote(command).kind).toBe('deny')
    expect((await $.tool.run({ tool: 'Bash', tool_use_id: 'invalid', command })).deny).toContain('exec')
  }
  expect(local).toBe(0)
})

test('Bash 先保留内置检查，tool.run 再请求 exec，保留退出码、超时和取消原因', async ($, on) => {
  const calls: unknown[] = []
  let answer: ToolCallResult | undefined = { result: '', text: 'exit=0\na\nb' }
  let allowed = false
  on('tool.check', { tool: 'Bash' }, () => ({ decision: allowed ? 'allow' : 'deny', reason: '内置检查' }))
  on('agent.call', ($, e) => {
    calls.push(e)
    if (!answer) throw new Error('失败')
    return { value: answer }
  })
  expect((await $.tool.call(bash)).text).toContain('内置检查')
  expect(calls).toEqual([])
  allowed = true
  await $.tool.call({ tool: 'Bash', command: 'ls /ssh/web/log' })
  expect(calls.pop()).toMatchObject({ tool: 'mcp__remote-ssh__exec', input: { host: 'web', cmd: "ls '/log'", max_chars: 20000 } })
  const run = () => $.tool.run({ ...bash, tool_use_id: 'bash', timeout: 1201 })
  expect((await run()).result).toEqual({ stdout: 'a\nb', stderr: '', interrupted: false })
  expect(calls.pop()).toEqual({ tool: 'mcp__remote-ssh__exec', input: { host: 'web', cmd: "cd '/srv' && rg test", sudo: true, timeout: 2, max_chars: 20000 }, agentId: 'sub' })
  for (const code of ['1', '2', '255（ssh 连接出错）']) {
    answer = { result: '', text: `exit=${code}\n原因` }
    expect((await run()).deny).toBe(`远端命令已执行，退出状态 exit=${code}：\n原因`)
  }
  for (const text of ['超时：连接断开', '客户端取消了调用', '未知响应']) {
    answer = { result: '', text }
    expect((await run()).deny).toBe(text)
  }
  answer = { isError: true, result: '', text: 'exit=255\n连接出错' }
  expect((await run()).deny).toBe(answer.text)
  answer = { deny: '权限拒绝' }
  expect((await run()).deny).toBe('权限拒绝')
  answer = undefined
  expect((await run()).deny).toContain('远端 Bash 执行失败')
})

test('Monitor 只允许跟踪远端单个日志文件或单机目录下的命令和轮询', () => {
  expect(parseMonitorRemote('tail -n 2 -q --retry --follow=name /ssh-sudo/web/log')).toEqual({
    kind: 'remote', host: 'web', sudo: true, cmd: "tail -n 2 -q --retry --follow=name '/log'",
  })
  for (const cmd of ['while true; do date; sleep 2; done', 'until test -f done; do ls; sleep 1; done', 'journalctl -f']) {
    expect(parseMonitorRemote(`cd /ssh/web/dir && ${cmd}`)).toEqual({ kind: 'remote', host: 'web', sudo: false, cmd: `cd '/dir' && ${cmd}` })
  }
  for (const cmd of ['while true; do x; y; sleep 1; done', 'while true; do cat /ssh/b/log; sleep 1; done', 'while true; do x; sleep $n; done']) {
    expect(parseMonitorRemote(`cd /ssh/web/dir && ${cmd}`).kind).toBe('deny')
  }
})

test('Monitor 先校验超时和原命令的权限，被拒时不打开通道', async ($, on) => {
  const checks: unknown[] = [], calls: unknown[] = []
  on('tool.check', { tool: 'Monitor' }, ($, e) => { checks.push(e.input); return { decision: 'deny', reason: '拒绝原命令' } })
  on('tool.list', () => ({ value: [{ name: open, description: '', mcp: true }] }))
  on('agent.call', ($, e) => { calls.push(e); return { value: { deny: '不应调用' } } })
  for (const timeout_ms of [0, -1, NaN, Infinity]) {
    expect((await $.tool.call({ ...monitor, timeout_ms })).deny).toBe('远端 Monitor 的 timeout_ms 须为正数。')
  }
  expect(checks).toEqual([])
  for (const command of [monitor.command, 'cd /ssh/web/logs && date']) {
    expect((await $.tool.call({ ...monitor, command })).deny).toBe('拒绝原命令')
    expect(checks.pop()).toEqual({ command, description: monitor.description, timeout_ms: monitor.timeout_ms })
  }
  expect(calls).toEqual([])
})

test('Monitor 仅在 monitor_open 授权后交给本机接收脚本，ws 和本机原样放行', async ($, on) => {
  let available = false, response: ToolCallResult = { result: '', text: JSON.stringify({ socket: "/tmp/s'ock", tokenFile: '/tmp/t ok' }) }
  const calls: unknown[] = []
  on('tool.check', { tool: 'Monitor' }, () => ({ decision: 'allow' }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('tool.list', () => ({ value: available ? [{ name: open, description: '', mcp: true }] : [] }))
  on('agent.call', ($, e) => { calls.push(e); return { value: response } })
  on('tool.call', { tool: 'Monitor' }, ($, e) => ({ deny: e.ws?.url ?? e.command ?? '空' }))
  expect((await $.tool.call({ ...monitor, command: undefined, ws: { url: 'wss://local' } })).deny).toBe('wss://local')
  expect((await $.tool.call({ ...monitor, command: undefined })).deny).toBe('空')
  expect((await $.tool.call(monitor)).deny).toContain('请先升级')
  expect(calls).toEqual([])
  available = true
  const rewritten = (await $.tool.call({ ...monitor, agentId: 'sub' })).deny!
  expect(rewritten.startsWith("node '")).toBe(true)
  expect(rewritten).toContain("/scripts/monitor-recv.mjs' '/tmp/s'\\''ock' '/tmp/t ok'")
  expect(calls.pop()).toEqual({ tool: open, agentId: 'sub', input: { host: 'web', cmd: "tail -F '/var/log/app'", timeout: 300 } })
  await $.tool.call({ ...monitor, command: `${monitor.command} -n 0 | grep ERROR` })
  expect(calls.pop()).toMatchObject({ tool: open, input: { host: 'web', cmd: "tail -F -n 0 '/var/log/app' | stdbuf -oL grep ERROR" } })
  const loop = 'while true; do ls; sleep 1; done'
  for (const [ms, seconds] of [[1, 1], [1500, 2], [2000000, 1800]] as const) {
    await $.tool.call({ ...monitor, command: `cd /ssh-sudo/web/logs && ${loop}`, timeout_ms: ms })
    expect(calls.pop()).toMatchObject({ input: { host: 'web', cmd: `cd '/logs' && ${loop}`, sudo: true, timeout: seconds } })
  }
  response = { deny: '不允许' }
  expect((await $.tool.call(monitor)).deny).toBe('不允许')
  response = { result: '', isError: true, text: '服务报错' }
  expect((await $.tool.call(monitor)).deny).toBe('服务报错')
  for (const text of ['{', '{}', '{"socket":"relative","tokenFile":"/t"}', '{"socket":"/s","tokenFile":""}']) {
    response = { result: '', text }
    expect((await $.tool.call(monitor)).deny).toContain('无法启动远端 Monitor')
  }
})

test('Monitor 原命令要求确认时，接收脚本的 allow 不能替代确认，deny 仍有效', async ($, on) => {
  let command = '', id = '', receiver: 'allow' | 'deny' = 'allow'
  const checks: unknown[] = []
  const check = (tool_use_id?: string) => $.tool.check({ tool: 'Monitor', tool_use_id, input: { command } })
  on('tool.check', { tool: 'Monitor' }, (_, e) => {
    const input = e.input as { command: string }
    if (input.command === monitor.command) return { decision: 'ask', reason: '需要审核' }
    if (e.tool_use_id) id = e.tool_use_id
    command = input.command
    return { decision: receiver, reason: '接收脚本规则' }
  })
  on('tool.list', () => ({ value: [{ name: open, description: '', mcp: true }] }))
  on('agent.call', () => ({ value: { result: '', text: '{"socket":"/tmp/s","tokenFile":"/tmp/t"}' } }))
  // 测试环境没有人确认，拒绝后在清理通道期间查询尚未移除的权限记录。
  on('process.run', async (_, e) => {
    expect(e.argv.slice(2)).toEqual(['--cancel', '/tmp/s', '/tmp/t'])
    expect(id).not.toBe('')
    checks.push(await check(id), await check())
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  expect((await $.tool.call(monitor)).isError).toBe(true)
  expect(command).toContain('monitor-recv.mjs')
  const ask = { decision: 'ask', reason: `需要审核（原命令：${monitor.command}）` }
  expect(checks.splice(0)).toMatchObject([ask, ask])
  expect((await check(id)).decision).toBe('allow')
  expect((await check()).decision).toBe('allow')
  receiver = 'deny'
  await $.tool.call(monitor)
  const deny = { decision: 'deny', reason: '接收脚本规则' }
  expect(checks).toMatchObject([deny, deny])
})

test('Monitor 原命令放行时不额外确认，接收脚本被拒、失败或抛错都取消通道', async ($, on) => {
  let mode = 'deny', command = ''
  const cancellations: Array<{ argv: readonly string[], init?: { timeoutMs?: number } }> = []
  on('tool.check', { tool: 'Monitor' }, () => ({ decision: 'allow' }))
  on('tool.list', () => ({ value: [{ name: open, description: '', mcp: true }] }))
  on('agent.call', () => ({ value: { result: '', text: '{"socket":"/tmp/s","tokenFile":"/tmp/t"}' } }))
  on('process.run', (_, e) => {
    cancellations.push(e)
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('tool.call', { tool: 'Monitor' }, (_, e) => {
    command = e.command!
    if (mode === 'throw') throw new Error('启动异常')
    if (mode === 'error') return { result: '', isError: true, text: '启动失败' }
    if (mode === 'deny') return { deny: '不启动' }
    return { result: { taskId: 'm', timeoutMs: 300000 } }
  })
  for (mode of ['deny', 'error', 'throw', 'ok']) {
    const result = await $.tool.call(monitor)
    expect(command).toContain('monitor-recv.mjs')
    if (mode === 'ok') {
      expect(result.result).toMatchObject({ taskId: 'm' })
      expect(cancellations).toEqual([])
    } else {
      const cancel = cancellations.pop()!
      expect(cancel.argv[1]).toContain('/scripts/monitor-recv.mjs')
      expect(cancel.argv).toEqual(['node', cancel.argv[1], '--cancel', '/tmp/s', '/tmp/t'])
      expect(cancel.init).toEqual({ timeoutMs: 5000 })
    }
  }
})

test('Monitor 按调用编号核对命令，PreToolUse 只多加一个空格也会拒绝并取消', async ($, on) => {
  let original: 'ask' | 'allow' = 'ask', cancelled = 0, ran = 0
  let id = '', command = ''
  on('tool.list', () => ({ value: [{ name: open, description: '', mcp: true }] }))
  on('agent.call', () => ({ value: { result: '', text: '{"socket":"/tmp/s","tokenFile":"/tmp/t"}' } }))
  on('classic.PreToolUse', { tool: 'Monitor' }, (_, e) => {
    id = e.tool_use_id
    command = e.command!
    return { updatedInput: { description: monitor.description, timeout_ms: monitor.timeout_ms, command: command.replace('node ', 'node  ') } }
  })
  on('tool.check', { tool: 'Monitor' }, (_, e) => ({ decision: e.tool_use_id ? 'allow' : original }))
  on('tool.run', { tool: 'Monitor' }, () => { ran++; return { result: { taskId: 'm', timeoutMs: 300000 } } })
  on('process.run', (_, e) => {
    expect(e.argv[2]).toBe('--cancel')
    cancelled++
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  for (original of ['ask', 'allow'] as const) {
    const r = await $.tool.call(monitor)
    expect(id).not.toBe('')
    expect(command).toContain('monitor-recv.mjs')
    expect(r.text).toContain('远端 Monitor 接收命令被意外改写，已拒绝执行。')
  }
  expect(ran).toBe(0)
  expect(cancelled).toBe(2)
})
