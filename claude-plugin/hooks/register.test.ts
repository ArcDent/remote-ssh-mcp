import type { On, ToolCallResult } from 'claude-code'
import { expect, test } from 'claude-code/testing'

const target = 'mcp__remote-ssh__file_write'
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
  await $.tool.run({ ...args, tool: target, tool_use_id: 'append', path: '/b', mode: 'append' })
  expect(await write('/b')).toEqual({ ...args, path: '/b', mode: 'create' })
  await $.tool.run({ ...args, tool: target, tool_use_id: 'write', path: '/b' })
  expect(await write('/b')).toEqual({ ...args, path: '/b' })
  await $.session.end({ reason: 'clear', sessionId: 's', resume: { id: 's' } } as never)
  expect(await write('/b')).toEqual({ ...args, path: '/b', mode: 'create' })
})

test('图片按内容认类型，内容不是图片就拒绝', async ($, on) => {
  let stdout = '/9j/AA'
  on('mcp.call', () => reply('exit=0\n4'))
  on('process.run', () => ({ value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  const image = { ...read, file_path: '/ssh/web/a.png' }
  expect((await $.tool.run(image)).result).toEqual({ type: 'image', file: { base64: stdout, type: 'image/jpeg', originalSize: 4 } })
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

test('连上并开了 file_write 才注入说明，只列开着的工具', async ($, on) => {
  let isConnected = true, names = [target, 'mcp__remote-ssh__reboot']
  on('prompt.context', ($, e) => ({ blocks: e.blocks }))
  on('mcp.connect', () => ({ value: isConnected ? { isConnected, server: 'remote-ssh' } : { isConnected, reason: 'failed', message: '' } }))
  on('tool.list', () => ({ value: names.map(name => ({ name })) }))
  const blocks = async () => (await $.prompt.context({ blocks: [] })).blocks
  const [block] = await blocks()
  expect(block!.text).toContain('/ssh-sudo/<别名>/')
  expect(block!.text).toContain('：reboot。')
  expect(block!.text).not.toContain('ssh_port')
  names = ['mcp__remote-ssh__exec']
  expect(await blocks()).toEqual([])
  isConnected = false
  expect(await blocks()).toEqual([])
})
