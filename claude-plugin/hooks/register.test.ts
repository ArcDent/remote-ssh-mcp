import type { On, ToolCallResult } from 'claude-code'
import { expect, test } from 'claude-code/testing'

const target = 'mcp__remote-ssh__file_write'
const busy = '同一文件正在写入，请等写入完成后重新用 Read 读全再改。'
const edit = { tool: 'Edit', file_path: '/ssh-sudo/web/a', old_string: 'x', new_string: 'y' } as const
const read = { tool: 'Read', tool_use_id: 'read', file_path: '/ssh/web/a' } as const
const reply = (text: string) => ({ value: { content: [{ type: 'text' as const, text }], isError: false } })

/** 代替 file_write 应答，返回收到的调用。 */
function fileWrite(on: On, answer: () => ToolCallResult = () => ({ result: '', text: 'exit=0' })) {
  const calls: unknown[] = []
  on('agent.call', ($, e) => { calls.push(e); return { value: answer() } })
  return calls
}

test('本机 Edit 交给内置工具', async ($, on) => {
  const calls = fileWrite(on), builtin = { deny: '内置' }
  on('tool.call', { tool: 'Edit' }, () => builtin)
  expect(await $.tool.call({ ...edit, file_path: '/ssh-local/a' })).toEqual(builtin)
  expect(calls).toEqual([])
})

test('远端 Edit 转给 file_write，区分单处、全部和新建，结果按 Edit 的格式返回', async ($, on) => {
  const calls = fileWrite(on)
  for (const [extra, expected] of [
    [{}, { edits: [{ old: 'x', new: 'y' }] }],
    [{ replace_all: true }, { edits: [{ old: 'x', new: 'y', all: true }] }],
    [{ old_string: '' }, { content: 'y', mode: 'create' }],
  ]) {
    await $.tool.call({ ...edit, ...extra, agentId: 'sub' })
    expect(calls.pop()).toEqual({ tool: target, agentId: 'sub', input: { host: 'web', path: '/a', sudo: true, ...expected } })
  }
  const { result, context } = await $.tool.call({ ...edit, old_string: 'a\nb\nc\n', new_string: 'a\nB\nc\n' })
  expect(result).toMatchObject({ filePath: edit.file_path, structuredPatch: [{ lines: [' a', '-b', '+B', ' c'] }] })
  expect(context).toEqual(['exit=0'])
})

test('没写成时把原因交给模型，出错时不落回内置工具', async ($, on) => {
  let answer: ToolCallResult | undefined = { deny: '没放行' }
  fileWrite(on, () => { if (!answer) throw new Error(); return answer })
  expect((await $.tool.call(edit)).deny).toBe('没放行')
  answer = { isError: true, result: '', text: '出现 0 次' }
  expect((await $.tool.call(edit)).deny).toBe('出现 0 次')
  answer = undefined
  expect((await $.tool.call(edit)).deny).toContain('先用 Read 看改没改成。')
})

test('Write 只有在读全或成功写入后才覆盖，sudo 和普通路径共用记录', async ($, on) => {
  const calls = fileWrite(on)
  let output = 'exit=0\n2 2\na\n' + '<redacted>'.repeat(9500)
  on('mcp.call', () => reply(output))
  on('tool.run', { tool: target }, () => ({ result: 'exit=0' }))
  on('session.end', () => ({ sessionId: 's' }))
  const write = async (path = '/a') => {
    await $.tool.call({ tool: 'Write', file_path: '/ssh-sudo/web' + path, content: 'c' })
    return (calls.pop() as { input: unknown }).input
  }
  const args = { host: 'web', path: '/a', sudo: true, content: 'c' }
  expect(await write()).toEqual({ ...args, mode: 'create' })
  expect((await $.tool.run(read)).result).toMatchObject({ file: { content: 'a', numLines: 1, truncatedByTokenCap: true } })
  expect(await write()).toEqual({ ...args, mode: 'create' })
  for (const unsafe of ['<redacted>', '\uFFFD']) {
    output = `exit=0\n1 1\n${unsafe}`
    await $.tool.run(read)
    expect(await write()).toEqual({ ...args, mode: 'create' })
  }
  output = 'exit=0\n2 2\na\nb\n[stderr]\nbash: warning: setlocale'
  expect((await $.tool.run(read)).result).toEqual({ type: 'text', file: { filePath: read.file_path, content: 'a\nb', numLines: 2, startLine: 1, totalLines: 2 } })
  expect(await write()).toEqual(args)
  expect(await write('/./a//.')).toEqual({ ...args, path: '/./a//.' })
  expect(await write('/tmp/../a')).toEqual({ ...args, path: '/tmp/../a', mode: 'create' })
  await $.tool.run({ ...args, tool: target, tool_use_id: 'empty-conn', conn: {} })
  expect(await write()).toEqual({ ...args, mode: 'create' })
  await $.tool.run({ ...args, tool: target, tool_use_id: 'append', path: '/b', mode: 'append' })
  expect(await write('/b')).toEqual({ ...args, path: '/b', mode: 'create' })
  await $.tool.run({ ...args, tool: target, tool_use_id: 'write', path: '/b' })
  expect(await write('/b')).toEqual({ ...args, path: '/b', expect_sha: '2e7d2c03a9507ae265ecf5b5356885a53393a2029d241394997265a1a25aefc6' })
  await $.session.end({ reason: 'clear', sessionId: 's', resume: { id: 's' } } as never)
  expect(await write('/b')).toEqual({ ...args, path: '/b', mode: 'create' })
})

test('Write 先核对 Read 的远端摘要，再核对刚写入的内容，外部修改后拒绝并撤销资格', async ($, on) => {
  const sha = 'a'.repeat(64), changed = '/a 读过以后又被改了，没有写入；请重新读取再改。'
  const write = { tool: 'Write', file_path: read.file_path, content: '先写\n', agentId: 'sub' } as const
  let current = sha
  const checks: unknown[] = []
  on('mcp.call', () => reply(`exit=0\n${sha}\n1 1\nold`))
  on('agent.call', async (_, e) => ({ value: await $.tool.call({ ...e.input, tool: target, agentId: e.agentId }) }))
  on('tool.check', { tool: target }, () => ({ decision: 'allow' }))
  on('tool.run', { tool: target }, (_, e) => {
    checks.push(e.expect_sha)
    if (e.mode === 'create') return { deny: '只允许新建' }
    if (e.expect_sha !== current) return { result: '', isError: true, text: changed }
    return { result: 'exit=0' }
  })
  await $.tool.run({ ...read, agentId: write.agentId })
  expect((await $.tool.call(write)).result).toMatchObject({ type: 'update' })
  current = '3aac471f705cee63f9fc4448bcbbb48c8a599db8313965c9444fb5574824f6a7'
  expect((await $.tool.call({ ...write, content: 'c' })).result).toMatchObject({ type: 'update' })
  current = 'b'.repeat(64)
  expect((await $.tool.call(write)).deny).toBe(changed)
  expect((await $.tool.call(write)).deny).toBe('只允许新建')
  expect(checks.slice(2)).toEqual(['2e7d2c03a9507ae265ecf5b5356885a53393a2029d241394997265a1a25aefc6', undefined])
})

test('没有 sha256sum 时读全后仍可连续覆盖，不要求远端核对摘要', async ($, on) => {
  const calls = fileWrite(on)
  on('mcp.call', () => reply('exit=0\n1 1\nold'))
  on('tool.run', { tool: target }, () => ({ result: 'exit=0' }))
  await $.tool.run(read)
  await $.tool.run({ tool: target, tool_use_id: 'first', host: 'web', path: '/a', content: 'new' })
  await $.tool.call({ tool: 'Write', file_path: read.file_path, content: 'again' })
  expect(calls.pop()).toEqual({ tool: target, input: { host: 'web', path: '/a', content: 'again' } })
})

test('主会话和子代理只用各自的读取和写入资格，写入撤销所有旧资格，after 不授予新资格', async ($, on) => {
  const calls = fileWrite(on), args = { host: 'web', path: '/a', content: 'c' }
  on('mcp.call', () => reply('exit=0\n1 1\nold'))
  on('tool.run', { tool: target }, () => ({ result: 'exit=0' }))
  const mode = async (agentId?: string) => {
    await $.tool.call({ tool: 'Write', file_path: read.file_path, content: 'c', agentId })
    return (calls.pop() as { input: { mode?: string } }).input.mode
  }
  await $.tool.run({ ...read, agentId: 'sub' })
  expect(await mode()).toBe('create')
  await $.tool.run(read)
  expect(await mode()).toBe(undefined)
  expect(await mode('sub')).toBe(undefined)
  await $.tool.run({ ...args, tool: target, tool_use_id: 'sub', agentId: 'sub' })
  expect(await mode()).toBe('create')
  expect(await mode('sub')).toBe(undefined)
  await $.tool.run({ ...args, tool: target, tool_use_id: 'main', after: 'true' })
  expect(await mode('sub')).toBe('create')
  expect(await mode()).toBe('create')
})

test('两个代理同时读全同一个文件，各自都能覆盖', async ($, on) => {
  const calls = fileWrite(on)
  let resume!: () => void, started!: () => void, n = 0
  const wait = new Promise<void>(resolve => { resume = resolve }), entered = new Promise<void>(resolve => { started = resolve })
  on('mcp.call', async () => {
    if (++n === 1) { started(); await wait }
    return reply('exit=0\n1 1\na')
  })
  const slow = $.tool.run(read)
  await entered
  await $.tool.run({ ...read, tool_use_id: 'sub', agentId: 'sub' })
  resume()
  await slow
  for (const agentId of [undefined, 'sub']) {
    await $.tool.call({ tool: 'Write', file_path: read.file_path, content: 'a', agentId })
    expect((calls.pop() as { input: { mode?: string } }).input.mode).toBe(undefined)
  }
})

test('图片按内容认类型，内容不是图片就拒绝', async ($, on) => {
  let stdout = '/9j/AA==', isStdoutTruncated = false
  on('mcp.call', () => reply('exit=0\n' + atob(stdout).length))
  on('process.run', () => ({ value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated, isStderrTruncated: false } }))
  const image = { ...read, file_path: '/ssh/web/a.png' }
  expect((await $.tool.run(image)).result).toEqual({ type: 'image', file: { base64: stdout, type: 'image/jpeg', originalSize: 4 } })
  isStdoutTruncated = true
  expect((await $.tool.run(image)).deny).toContain('截断')
  isStdoutTruncated = false
  stdout = 'PGh0bWw+'
  expect((await $.tool.run(image)).deny).toBe('web:/a.png 的内容不是 png、jpg、gif 或 webp 图片，用 exec 处理。')
})

test('Read 区分目录、行太长和命令失败，保留错误输出，出错时不落回本机', async ($, on) => {
  let output = 'exit=0\ndirectory'
  on('mcp.call', () => { if (!output) throw new Error(); return reply(output) })
  expect((await $.tool.run(read)).deny).toBe('这是目录，列目录用 exec 跑 ls。')
  output = 'exit=0\n1 0 cut'
  expect((await $.tool.run(read)).deny).toBe('web:/a 第 1 行超过 95 KB，用 exec 取其中一段。')
  for (output of ['exit=1\n[stderr]\nmissing', 'exit=0\n欢迎登录\n1 1\na']) {
    expect((await $.tool.run(read)).deny).toBe(`读不到 web:/a。${output}`)
  }
  output = 'exit=1\n[stderr]\nPermission denied'
  expect((await $.tool.run(read)).deny).toContain('要 root 权限就读 /ssh-sudo/web/a。')
  output = ''
  expect((await $.tool.run(read)).deny).toContain('读不到 /ssh/web/a。')
})

for (const visible of [false, true]) {
  test(`工具可见性、提示与报错一致，showFileWrite=${visible}`, visible ? { options: { showFileWrite: true } } : {}, async ($, on) => {
    on('tool.offer', () => ({ isOffered: true }))
    const offered = async (tool: string) => (await $.tool.offer({ tool, for: 'list', provider: { plugin: 'engine', tier: 'core' } })).isOffered
    let error = 'edits[0].old 出现了 2 次，或传 all: true 全部替换。'
    fileWrite(on, () => ({ result: '', text: error, isError: true }))
    let connected = true, names = ['file_write', 'monitor_open', 'pipe', 'reboot', 'firewall', 'ssh_port', 'xui_api']
    on('prompt.context', ($, e) => ({ blocks: e.blocks }))
    on('mcp.connect', () => ({ value: connected ? { isConnected: true, server: 'remote-ssh' } : { isConnected: false, reason: 'failed', message: '' } }))
    on('tool.list', () => ({ value: names.map(name => ({ name: `mcp__remote-ssh__${name}`, description: '', mcp: true })) }))
    expect(await offered(target)).toBe(visible)
    expect(await offered('mcp__remote-ssh__monitor_open')).toBe(false)
    expect(await offered('mcp__remote-ssh__exec')).toBe(true)
    expect((await $.tool.call(edit)).deny).toBe(visible ? error : 'Edit 的 old_string 出现了 2 次，或传 replace_all: true 全部替换。')
    error = '已经存在，请用 edits 改其中几处。'
    expect((await $.tool.call(edit)).deny).toContain(visible ? 'edits' : 'Edit')
    error = 'sudo 要密码，请传 pswd。'
    const sudo = (await $.tool.call(edit)).deny
    expect(sudo).toContain(visible ? 'pswd' : 'SSH_MCP_SUDO_PW_DIR')
    if (!visible) expect(sudo).toContain('showFileWrite')
    const blocks = async () => (await $.prompt.context({ blocks: [] })).blocks
    const [block] = await blocks()
    expect(block!.name).toBe('remoteHosts')
    for (const text of ['/ssh-sudo/<别名>/', 'PDF', '.ipynb', 'Monitor', 'tail -F', ...names.slice(2)]) expect(block!.text).toContain(text)
    expect(block!.text).toContain('- 读写文件用 Read、Edit、Write，路径写 /ssh/<别名>/<绝对路径>，要 root 权限写 /ssh-sudo/<别名>/<绝对路径>；覆盖和修改前会自动备份到 ~/ops-backups/ 并保留权限，含 <redacted> 打码的文件可直接用 Edit 局部修改。Read 支持文本、图片、PDF 和 .ipynb。图片和 PDF 只能用登录用户读取，PDF 和 .ipynb 只读。' + (visible ? '只有要带 after 或追加时才直接调 file_write。' : ''))
    expect(block!.text).toContain("- 实时盯远端日志或条件轮询用 Monitor，必须以 tail -F /ssh/<别名>/<路径> 或 cd /ssh/<别名>/<目录> && <单条命令或简单 while/until 轮询> 开头，要过滤就直接在后面接管道，如 2>&1 | grep -E 'ERROR|^tail:'；/ssh/ 和 /ssh-sudo/ 是虚拟路径而非本机挂载目录，写进多行脚本或循环体不会走远端。")
    expect(block!.text.includes('直接调 file_write')).toBe(visible)
    expect(block!.text).not.toContain('exec')
    names = ['exec', 'monitor_open']
    const wait = (await blocks())[0]!.text
    expect(wait).toContain('几分钟内能等到的，用一条 exec 把触发、等待、取结果做完，timeout 设够，不用 Monitor。要长时间盯着、每条新日志都要马上处理时才用 Monitor，必须以 tail -F /ssh/<别名>/<路径>')
    expect(wait).not.toContain('实时盯远端日志或条件轮询')
    names = ['exec']
    const text = (await blocks())[0]!.text
    for (const word of ['优先用 exec，直接调用，不用先搜索工具', 'PowerShell', 'redact:false', 'cd /ssh/', '仅对本次有效', 'ssh、scp、rsync', '没读全']) expect(text).toContain(word)
    for (const word of ['file_write', 'Monitor', 'Edit', 'ssh_port']) expect(text).not.toContain(word)
    names = ['monitor_open']
    expect(await blocks()).toEqual([])
    names = ['exec', 'file_write']
    connected = false
    expect(await blocks()).toEqual([])
  })
}

test('再次 Read 一开始就撤销覆盖，较早的完整读取晚到也不能放行', async ($, on) => {
  const calls = fileWrite(on)
  const writeMode = async () => {
    await $.tool.call({ tool: 'Write', file_path: read.file_path, content: 'a' })
    return (calls.pop() as { input: { mode?: string } }).input.mode
  }
  let resume!: () => void, started!: () => void, n = 0
  const wait = new Promise<void>(resolve => { resume = resolve })
  const entered = new Promise<void>(resolve => { started = resolve })
  on('mcp.call', async () => {
    const index = ++n
    if (index === 2) { started(); await wait }
    return reply(index === 3 ? 'exit=0\n3 1\na' : 'exit=0\n1 1\na')
  })
  await $.tool.run(read)
  expect(await writeMode()).toBe(undefined)
  const slow = $.tool.run({ ...read, tool_use_id: 'slow' })
  await entered
  expect(await writeMode()).toBe('create')
  await $.tool.run({ ...read, tool_use_id: 'fast', limit: 1 })
  resume()
  await slow
  expect(await writeMode()).toBe('create')
})

test('临时连接写入不算读过，远端特殊格式只读，NotebookEdit 不接管本机', async ($, on) => {
  const calls = fileWrite(on)
  on('tool.run', { tool: target }, () => ({ result: 'exit=0' }))
  on('tool.call', { tool: 'NotebookEdit' }, () => ({ deny: '内置' }))
  const write = { tool: 'Write', content: 'x' } as const
  await $.tool.run({ tool: target, tool_use_id: 'conn', host: 'web', path: '/a', content: 'x', conn: { port: 2222 } })
  await $.tool.call({ ...write, file_path: read.file_path })
  expect(calls.pop()).toMatchObject({ input: { mode: 'create' } })
  for (const path of ['/a.PDF', '/a.ipynb', '/a.PDF/.', '/a.ipynb//']) {
    await $.tool.run({ tool: target, tool_use_id: 'raw', host: 'web', path, content: 'x' })
    for (const prefix of ['/ssh/', '/ssh-sudo/']) {
      const file_path = prefix + 'web' + path
      for (const tool of [edit, write]) expect((await $.tool.call({ ...tool, file_path })).deny).toContain('只读')
    }
  }
  const nb = { tool: 'NotebookEdit', new_source: 'x' } as const
  for (const prefix of ['/ssh/', '/ssh-sudo/']) expect((await $.tool.call({ ...nb, notebook_path: prefix + 'web/a.ipynb' })).deny).toContain('暂不支持')
  expect((await $.tool.call({ ...nb, notebook_path: '/tmp/a.ipynb' })).deny).toBe('内置')
  expect(calls).toEqual([])
})

test('旧的整份写入在不完整读取、读取失败或清空会话后才返回，不能恢复覆盖资格', async ($, on) => {
  const calls = fileWrite(on)
  let started!: () => void, pending!: Promise<void>, output = ''
  on('tool.run', { tool: target }, async () => { started(); await pending; return { result: 'exit=0' } })
  on('mcp.call', () => reply(output))
  on('session.end', () => ({ sessionId: 's' }))
  for (const action of ['partial', 'failed', 'clear']) {
    output = 'exit=0\n1 1\nold'
    await $.tool.run(read)
    let resume!: () => void
    const entered = new Promise<void>(resolve => { started = resolve })
    pending = new Promise<void>(resolve => { resume = resolve })
    const slow = $.tool.run({ tool: target, tool_use_id: action, host: 'web', path: '/a', content: 'new' })
    await entered
    if (action === 'clear') {
      await $.session.end({ reason: 'clear', sessionId: 's', resume: { id: 's' } } as never)
    } else {
      output = action === 'partial' ? 'exit=0\n2 1\npart' : 'exit=1\nmissing'
      await $.tool.run({ ...read, limit: 1 })
    }
    resume()
    await slow
    await $.tool.call({ tool: 'Write', file_path: read.file_path, content: 'c' })
    expect(calls.pop()).toMatchObject({ input: { mode: 'create' } })
  }
})

test('web 上相对路径的写入不能允许覆盖 web1 上的绝对路径', async ($, on) => {
  const calls = fileWrite(on)
  on('tool.run', { tool: target }, () => ({ result: 'exit=0' }))
  await $.tool.run({ tool: target, tool_use_id: 'relative', host: 'web', path: '1/etc/hosts', content: 'a' })
  await $.tool.call({ tool: 'Write', file_path: '/ssh/web1/etc/hosts', content: 'b' })
  expect(calls.pop()).toMatchObject({ input: { host: 'web1', path: '/etc/hosts', mode: 'create' } })
})

test('隐藏 file_write 只改调用提示，保留路径和 sudo 密码文件诊断', async ($, on) => {
  let text = '/tmp/edits.json 已经存在，或用 edits 改其中几处。'
  fileWrite(on, () => ({ isError: true, result: '', text }))
  expect((await $.tool.call(edit)).deny).toBe('/tmp/edits.json 已经存在，或用 Edit 改其中几处。')
  text = '没有读取 /etc/a 的权限，请带 sudo: true 重试。'
  expect((await $.tool.call(edit)).deny).toBe('没有读取 /etc/a 的权限，请改用 /ssh-sudo/ 开头的路径重试。')
  text = '/tmp/file_write 请调用 file_write，加 all: true。'
  expect((await $.tool.call(edit)).deny).toBe('/tmp/file_write 请调用 Edit 或 Write，加 replace_all: true。')
  for (text of ['SSH_MCP_SUDO_PW_DIR 的 sudo 密码文件权限为 644，须为 600。', 'sudo 密码文件有多行，格式错误。', 'sudo 密码错误，已停用。']) {
    expect((await $.tool.call(edit)).deny).toBe(text)
  }
  text = 'sudo 密码错误，已停用。向用户要到密码后带 pswd 重试。'
  const reason = (await $.tool.call(edit)).deny
  expect(reason).toContain('sudo 密码错误，已停用。')
  expect(reason).toContain('SSH_MCP_SUDO_PW_DIR')
  expect(reason).not.toContain('pswd')
})

test('Write 等待授权时读取资格变化，放行旧请求也不能覆写或恢复资格', async ($, on) => {
  const write = { tool: 'Write', file_path: read.file_path, content: 'new' } as const
  let output = '', started!: () => void, pending!: Promise<void>, writes = 0
  on('mcp.call', () => reply(output))
  on('session.end', () => ({ sessionId: 's' }))
  on('agent.call', async (_, e) => {
    if (e.input.mode === 'create') return { value: { deny: '只允许新建' } }
    started()
    await pending
    return { value: await $.tool.run({ ...e.input, tool: target, tool_use_id: 'authorized' }) }
  })
  on('tool.run', { tool: target }, () => { writes++; return { result: 'exit=0' } })
  for (const action of ['partial', 'failed', 'redacted', 'clear', 'reread', 'unchanged']) {
    output = 'exit=0\n1 1\nold'
    await $.tool.run(read)
    let resume!: () => void
    const entered = new Promise<void>(resolve => { started = resolve })
    pending = new Promise<void>(resolve => { resume = resolve })
    const slow = $.tool.call(write)
    await entered
    if (action === 'clear') {
      await $.session.end({ reason: 'clear', sessionId: 's', resume: { id: 's' } } as never)
    } else if (action !== 'unchanged') {
      if (action === 'partial') output = 'exit=0\n2 1\npart'
      if (action === 'failed') output = 'exit=1\nmissing'
      if (action === 'redacted') output = 'exit=0\n1 1\n<redacted>'
      await $.tool.run(read)
    }
    resume()
    const result = await slow
    if (action === 'unchanged') {
      expect(result.result).toMatchObject({ type: 'update' })
      expect(writes).toBe(1)
    } else {
      expect(result.deny).toBe('写入等待确认期间文件读取状态已变化，请重新用 Read 读全后再 Write。')
      expect(writes).toBe(0)
      if (action !== 'reread') expect((await $.tool.call(write)).deny).toBe('只允许新建')
    }
  }
})

test('Edit、追加写和独立写入会使等候授权的覆写失效，显式 overwrite 也要复核', { options: { showFileWrite: true } }, async ($, on) => {
  const args = { host: 'web', path: '/a', content: 'same' }
  let started!: () => void, pending!: Promise<void>, output = '', mode: string | undefined
  const runs: string[] = []
  on('mcp.call', () => reply(output))
  on('agent.call', async (_, e) => {
    if (e.input.edits) return { value: await $.tool.run({ ...e.input, tool: target, tool_use_id: 'edit' }) }
    expect(e.input.mode).toBe(undefined)
    started()
    await pending
    return { value: await $.tool.run({ ...e.input, mode, tool: target, tool_use_id: 'old' }) }
  })
  on('tool.run', { tool: target }, (_, e) => {
    runs.push(e.tool_use_id)
    if (e.tool_use_id === 'independent') return { isError: true, result: '', text: '写入失败' }
    return { result: 'exit=0' }
  })
  for (const action of ['edit', 'append', 'after', 'same', 'overwrite', 'conn']) {
    output = 'exit=0\n1 1\nold'
    await $.tool.run(read)
    mode = action === 'overwrite' ? 'overwrite' : undefined
    let resume!: () => void
    const entered = new Promise<void>(resolve => { started = resolve })
    pending = new Promise<void>(resolve => { resume = resolve })
    const slow = $.tool.call({ tool: 'Write', file_path: read.file_path, content: args.content })
    await entered
    if (action === 'edit') {
      await $.tool.call(edit)
    } else if (action === 'append') {
      await $.tool.run({ ...args, mode: 'append', tool: target, tool_use_id: action })
    } else if (action === 'conn') {
      await $.tool.run({ ...args, conn: { port: 2222 }, tool: target, tool_use_id: action })
    } else {
      if (action !== 'overwrite') {
        const extra = action === 'after' ? { after: 'false' } : {}
        const other = await $.tool.run({ ...args, ...extra, tool: target, tool_use_id: 'independent' })
        expect(other.isError).toBe(true)
      }
      output = 'exit=0\n2 1\npart'
      await $.tool.run(read)
    }
    resume()
    const r = await slow
    expect(r.deny).toContain('写入等待确认期间文件读取状态已变化')
    expect(runs).toEqual(action === 'overwrite' ? [] : [action === 'after' || action === 'same' ? 'independent' : action])
    runs.length = 0
  }
})

test('旧会话的新建请求在清空会话后才执行，不给新会话授予覆盖资格', async ($, on) => {
  let started!: () => void, resume!: () => void, first = true
  const entered = new Promise<void>(resolve => { started = resolve })
  const pending = new Promise<void>(resolve => { resume = resolve })
  const modes: unknown[] = []
  on('session.end', () => ({ sessionId: 's' }))
  on('agent.call', async (_, e) => {
    modes.push(e.input.mode)
    if (!first) return { value: { deny: '不写入' } }
    first = false
    started()
    await pending
    return { value: await $.tool.run({ ...e.input, tool: target, tool_use_id: 'create' }) }
  })
  on('tool.run', { tool: target }, () => ({ result: 'exit=0' }))
  const write = { tool: 'Write', file_path: read.file_path, content: 'create' } as const
  const old = $.tool.call(write)
  await entered
  await $.session.end({ reason: 'clear', sessionId: 's', resume: { id: 's' } } as never)
  resume()
  expect((await old).result).toMatchObject({ type: 'create' })
  await $.tool.call(write)
  expect(modes).toEqual(['create', 'create'])
})

for (const reread of [false, true]) {
  test(`相同内容的覆写乱序获批，只允许当前版本写入一次，期间重新读取=${reread}`, async ($, on) => {
    const write = { tool: 'Write', file_path: read.file_path, content: 'same' } as const
    let started!: () => void, resume!: () => void, first = true, writes = 0
    const entered = new Promise<void>(resolve => { started = resolve })
    const pending = new Promise<void>(resolve => { resume = resolve })
    on('mcp.call', () => reply('exit=0\n1 1\nold'))
    on('agent.call', async (_, e) => {
      if (first) { first = false; started(); await pending }
      return { value: await $.tool.run({ ...e.input, tool: target, tool_use_id: 'authorized', ...(reread ? { mode: 'overwrite' } : {}) }) }
    })
    on('tool.run', { tool: target }, () => { writes++; return { result: 'exit=0' } })
    await $.tool.run(read)
    const old = $.tool.call(write)
    await entered
    if (reread) await $.tool.run(read)
    expect((await $.tool.call(write)).result).toMatchObject({ type: 'update' })
    resume()
    expect((await old).deny).toContain('读取状态已变化')
    expect(writes).toBe(1)
  })
}

test('等待的 Write 已过期时，带 after 或 pswd 的独立写入仍按自身授权执行', { options: { showFileWrite: true } }, async ($, on) => {
  let started!: () => void, resume!: () => void, output = 'exit=0\n1 1\nold'
  const entered = new Promise<void>(resolve => { started = resolve })
  const pending = new Promise<void>(resolve => { resume = resolve })
  const runs: string[] = []
  on('mcp.call', () => reply(output))
  on('agent.call', async (_, e) => {
    started()
    await pending
    return { value: await $.tool.run({ ...e.input, tool: target, tool_use_id: 'old' }) }
  })
  on('tool.run', { tool: target }, (_, e) => { runs.push(e.tool_use_id); return { deny: '独立写入拒绝' } })
  await $.tool.run(read)
  const old = $.tool.call({ tool: 'Write', file_path: read.file_path, content: 'same' })
  await entered
  output = 'exit=0\n2 1\npart'
  await $.tool.run(read)
  for (const key of ['after', 'pswd']) {
    await $.tool.run({ tool: target, tool_use_id: key, host: 'web', path: '/a', content: 'same', [key]: 'fixture' })
  }
  resume()
  expect((await old).deny).toContain('读取状态已变化')
  expect(runs).toEqual(['after', 'pswd'])
})

test('Edit 未落盘时拒绝其他 Edit 和 Write，期间读到旧内容的 Write 事后也只能新建', async ($, on) => {
  const write = { tool: 'Write', file_path: read.file_path, content: '旧内容上的修改' } as const
  let editing!: () => void, finishEdit!: () => void
  const entered = new Promise<void>(resolve => { editing = resolve })
  const disk = new Promise<void>(resolve => { finishEdit = resolve })
  let content = 'x'
  const modes: unknown[] = []
  on('mcp.call', () => reply(`exit=0\n1 1\n${content}`))
  on('agent.call', async (_, e) => {
    if (e.input.edits) return { value: await $.tool.run({ ...e.input, tool: target, tool_use_id: 'edit' }) }
    modes.push(e.input.mode)
    return { value: await $.tool.run({ ...e.input, tool: target, tool_use_id: 'write' }) }
  })
  on('tool.run', { tool: target }, async (_, e) => {
    if (e.edits) {
      editing()
      await disk
      content = 'y'
    } else if (e.mode === 'create') return { deny: '文件已存在' }
    else content = String(e.content)
    return { result: 'exit=0' }
  })
  await $.tool.run(read)
  const change = $.tool.call(edit)
  await entered
  expect((await $.tool.run(read)).result).toMatchObject({ file: { content: 'x' } })
  expect((await $.tool.call(write)).deny).toBe(busy)
  expect((await $.tool.call({ ...edit, agentId: 'sub' })).deny).toBe(busy)
  finishEdit()
  await change
  expect((await $.tool.call(write)).deny).toBe('文件已存在')
  expect(content).toBe('y')
  expect(modes).toEqual(['create'])
  await $.tool.run(read)
  expect((await $.tool.call(write)).result).toMatchObject({ type: 'update' })
})

test('独立 file_write 新建在授权期间跨会话，完成后不能给新会话授予覆盖资格', { options: { showFileWrite: true } }, async ($, on) => {
  const calls = fileWrite(on)
  let waiting!: () => void, approve!: () => void, id = ''
  const entered = new Promise<void>(resolve => { waiting = resolve })
  const permission = new Promise<void>(resolve => { approve = resolve })
  on('session.end', () => ({ sessionId: 's' }))
  on('tool.check', { tool: target }, async (_, e) => {
    id = e.tool_use_id!
    waiting()
    await permission
    return { decision: 'allow' }
  })
  on('tool.run', { tool: target }, (_, e) => {
    expect(e.tool_use_id).toBe(id)
    return { result: 'exit=0' }
  })
  const old = $.tool.call({ tool: target, host: 'web', path: '/a', mode: 'create', content: 'old' })
  await entered
  await $.session.end({ reason: 'clear', sessionId: 's', resume: { id: 's' } } as never)
  approve()
  expect((await old).result).toBe('exit=0')
  await $.tool.call({ tool: 'Write', file_path: read.file_path, content: 'new' })
  expect(calls.pop()).toMatchObject({ input: { mode: 'create' } })
})

test('独立 file_write 还没落盘时，换用等价路径读全也不能让 Write 覆盖', async ($, on) => {
  const calls = fileWrite(on)
  const file_path = '/ssh/web/tmp/a'
  on('mcp.call', () => reply('exit=0\n1 1\nold'))
  on('tool.run', { tool: target }, async () => {
    await $.tool.run({ ...read, file_path })
    return { result: 'exit=0' }
  })
  for (const path of ['/tmp/./a', '/tmp//a']) {
    await $.tool.run({ tool: target, tool_use_id: path, host: 'web', path, content: 'new' })
    await $.tool.call({ tool: 'Write', file_path, content: 'stale' })
    expect(calls.pop()).toMatchObject({ input: { path: '/tmp/a', mode: 'create' } })
  }
})

test('写入期间拒绝 Edit、追加和独立写入，拒绝后仍拦截，晚到的旧 Read 也不能放行', async ($, on) => {
  const calls = fileWrite(on)
  const args = { tool: target, host: 'web', path: '/a', content: 'new' } as const
  let writing!: () => void, finish!: () => void, reading!: () => void, complete!: () => void
  const entered = new Promise<void>(resolve => { writing = resolve })
  const disk = new Promise<void>(resolve => { finish = resolve })
  const started = new Promise<void>(resolve => { reading = resolve })
  const delayed = new Promise<void>(resolve => { complete = resolve })
  let slow = false
  on('mcp.call', async () => {
    if (slow) { reading(); await delayed }
    return reply('exit=0\n1 1\nold')
  })
  on('tool.run', { tool: target }, async (_, e) => {
    if (e.tool_use_id !== 'first') return { isError: true, result: '', text: '不应执行' }
    writing()
    await disk
    return { result: 'exit=0' }
  })
  const assertCreate = async () => {
    await $.tool.call({ tool: 'Write', file_path: read.file_path, content: 'stale' })
    expect(calls.pop()).toMatchObject({ input: { mode: 'create' } })
  }
  const first = $.tool.run({ ...args, tool_use_id: 'first' })
  await entered
  expect((await $.tool.call(edit)).deny).toBe(busy)
  expect((await $.tool.call({ ...args, mode: 'append' })).deny).toBe(busy)
  expect((await $.tool.run({ ...args, tool_use_id: 'independent', agentId: 'sub' })).deny).toBe(busy)
  expect((await $.tool.run({ ...args, tool_use_id: 'append', mode: 'append' })).deny).toBe(busy)
  await $.tool.run(read)
  expect((await $.tool.call(edit)).deny).toBe(busy)
  expect(calls).toEqual([])
  slow = true
  const stale = $.tool.run({ ...read, tool_use_id: 'stale' })
  await started
  finish()
  await first
  complete()
  await stale
  await assertCreate()
})
