import type { On, TurnStepChunk } from 'claude-code'
import { expect, test, type Engine } from 'claude-code/testing'

const step = { turnId: 'turn', index: 0, model: 'test', messageCount: 1 }
const target = 'mcp__remote-ssh__file_write'
const head = { kind: 'tool', index: 0, id: 'call', name: 'Edit' } as const
const input = (json: string) => ({ kind: 'input', index: 0, json } as const)
const stop = { kind: 'stop', stopReason: 'tool_use', usage: null } as const

function stream($: Engine, on: On) {
  let chunks: TurnStepChunk[]
  on('turn.step', async function* () {
    yield* chunks
    yield stop
    return { ...step, ...stop, answer: '', toolUses: [] }
  })
  return async (...parts: TurnStepChunk[]) => {
    chunks = parts
    const seen = []
    for await (const chunk of $.turn.step(step)) seen.push(chunk)
    return seen
  }
}

test('本机 Edit 一收到完整路径就放行，参数片段不变', async ($, on) => {
  const path = input('{"file_path":"/ssh-local/a",')
  const rest = input(' "old_string":"a","new_string":"b"}')
  const text = { kind: 'text', index: 1, text: 'next' } as const
  expect(await stream($, on)(head, path, text, rest)).toEqual([head, path, text, rest, stop])
})

test('远端 Edit 保留编号，区分单处、全部和新建，坏 JSON 在 stop 时原样返回', async ($, on) => {
  const run = stream($, on)
  const args = { file_path: '/ssh-sudo/web/a', old_string: 'x', new_string: 'y' }
  for (const [extra, expected] of [
    [{}, { edits: [{ old: 'x', new: 'y' }] }],
    [{ replace_all: true }, { edits: [{ old: 'x', new: 'y', all: true }] }],
    [{ replace_all: 'false' }, { edits: [{ old: 'x', new: 'y' }] }],
    [{ old_string: '' }, { content: 'y', mode: 'create' }],
  ]) {
    const [tool, part] = await run(head, input(JSON.stringify({ ...args, ...extra })))
    expect(tool).toEqual({ ...head, name: target })
    expect(part?.kind === 'input' && JSON.parse(part.json)).toEqual({ host: 'web', path: '/a', sudo: true, ...expected })
  }
  const bad = input('{"file_path":"/ssh/web/a",')
  expect(await run(head, bad)).toEqual([head, bad, stop])
})

const read = { tool: 'Read', tool_use_id: 'read', file_path: '/ssh/web/a' } as const
const reply = (text: string) => ({ value: { content: [{ type: 'text' as const, text }], isError: false } })

test('Write 只有在读全或成功写入后才覆盖，sudo 和普通路径共用记录', async ($, on) => {
  const run = stream($, on)
  let output = 'exit=0\n2 2\na\n' + '<redacted>'.repeat(9500)
  on('mcp.call', () => reply(output))
  on('tool.run', { tool: target }, () => ({ result: 'exit=0' }))
  on('session.end', () => ({ sessionId: 's' }))
  const write = async (path = '/a') => {
    const [tool, part] = await run({ ...head, name: 'Write' }, input(JSON.stringify({ file_path: '/ssh-sudo/web' + path, content: 'c' })))
    expect(tool).toEqual({ ...head, name: target })
    return part?.kind === 'input' && JSON.parse(part.json)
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
