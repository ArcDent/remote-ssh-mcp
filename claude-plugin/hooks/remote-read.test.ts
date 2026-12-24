import { expect, test } from 'claude-code/testing'

const pdf = { tool: 'Read', tool_use_id: 'pdf', file_path: '/ssh/web/a.PDF' } as const
const notebook = { ...pdf, tool_use_id: 'ipynb', file_path: '/ssh-sudo/web/a.ipynb' }
const reply = (text: string) => ({ value: { content: [{ type: 'text' as const, text }], isError: false } })

test('文本摘要不进入正文，没有 sha256sum 时仍按行数读取', async ($, on) => {
  const read = { ...pdf, file_path: '/ssh/web/a' }, body = 'b'.repeat(64)
  let output = ''
  on('mcp.call', () => reply(output))
  for (const header of ['a'.repeat(64) + '\n', '']) {
    output = `exit=0\n${header}2 2\n${body}\n尾`
    expect((await $.tool.run(read)).result).toEqual({ type: 'text', file: {
      filePath: read.file_path, content: `${body}\n尾`, numLines: 2, startLine: 1, totalLines: 2,
    } })
  }
})

test('图片限 3 MiB，PNG 边长最多 8000，大小与预检不符时不返回图片', async ($, on) => {
  let size = 3145729, reads = 0
  const header = '\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\x1f@\0\0\x1f'
  let stdout = btoa(header + 'A')
  const image = { ...pdf, file_path: '/ssh/web/x.png' }
  on('mcp.call', () => reply('exit=0\n' + size))
  on('process.run', () => {
    reads++
    return { value: { stdout, exitCode: 0, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  expect((await $.tool.run(image)).deny).toContain('3 MiB')
  expect(reads).toBe(0)
  size = 24
  expect((await $.tool.run(image)).deny).toContain('8000×8001')
  stdout = btoa(header + '@')
  expect((await $.tool.run(image)).result).toMatchObject({ type: 'image', file: { type: 'image/png' } })
  size++
  expect((await $.tool.run(image)).deny).toContain('截断')
})

test('Claude 主会话用原生 PDF，先经 exec 核对大小，拒绝 sudo、错误魔数、截断和读取期间变长', async ($, on) => {
  let size = 8, stdout = btoa('%PDF-1.7'), exitCode = 0, truncated = false, model = 'Claude-Opus'
  const commands: string[] = [], processes: unknown[] = []
  on('session.model', () => ({ value: model }))
  on('mcp.call', ($, e) => {
    expect(e).toMatchObject({ server: 'remote-ssh', tool: 'exec', args: { host: 'web', max_chars: 100000 } })
    commands.push(String(e.args.cmd))
    return reply(`exit=0\n${size}`)
  })
  on('process.run', ($, e) => {
    processes.push(e)
    return { value: { stdout, exitCode, stderr: '连接断开', isStdoutTruncated: truncated, isStderrTruncated: false } }
  })
  expect((await $.tool.run({ ...pdf, file_path: '/ssh-sudo/web/a.pdf' })).deny).toBe('PDF 暂不支持通过 /ssh-sudo/ 读取。')
  expect(commands).toEqual([])
  size = 2097153
  expect((await $.tool.run(pdf)).deny).toContain('2 MiB')
  expect(processes).toEqual([])
  size = 8
  expect((await $.tool.run(pdf)).result).toEqual({ type: 'pdf', file: { filePath: pdf.file_path, base64: stdout, originalSize: size } })
  for (const part of ['-d', '-f', 'wc -c', '2097152']) expect(commands[0]).toContain(part)
  expect(processes[0]).toEqual({ argv: ['ssh', '-T', '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ControlPersist=no',
    '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-o', 'ConnectionAttempts=1', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '--', 'web',
    "[ -f '/a.PDF' ] && : < '/a.PDF' || exit 1; head -c 2097153 < '/a.PDF' | base64 | tr -d '\\r\\n'"], init: { timeoutMs: 120000 } })
  for (model of ['us.anthropic.claude-sonnet-4', 'publishers/anthropic/models/claude-sonnet-4', 'vertex:claude-sonnet-4']) {
    expect((await $.tool.run(pdf)).result).toMatchObject({ type: 'pdf' })
  }
  stdout = btoa('%PDD-1.7')
  expect((await $.tool.run(pdf)).deny).toContain('%PDF-')
  stdout = btoa('%PDF-1.7!')
  expect((await $.tool.run(pdf)).deny).toContain('大小变化')
  stdout = 'abcdef$!'
  expect((await $.tool.run(pdf)).deny).toContain('base64')
  stdout = btoa('%PDF-1.7')
  truncated = true
  expect((await $.tool.run(pdf)).deny).toContain('截断')
  truncated = false; exitCode = 1
  expect((await $.tool.run(pdf)).deny).toContain('连接断开')
})

test('PDF 恰好 2 MiB 可读，多一个字节即使预检正常也拒绝', async ($, on) => {
  const size = 2097152, data = '%PDF-1.7' + 'x'.repeat(size - 8)
  let stdout = btoa(data)
  on('session.model', () => ({ value: 'claude-test' }))
  on('mcp.call', () => reply(`exit=0\n${size}`))
  on('process.run', () => ({ value: { stdout, exitCode: 0, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  expect((await $.tool.run(pdf)).result).toMatchObject({ type: 'pdf', file: { originalSize: size } })
  stdout = btoa(data + 'x')
  expect((await $.tool.run(pdf)).deny).toContain('大小变化')
})

test('PDF 分页、子代理和未知模型走远端 pdftotext，保留打码和截断信息', async ($, on) => {
  let model = 'unknown', output = 'exit=0\n2 2\na\n<redacted>'
  const commands: string[] = []
  on('session.model', () => ({ value: model }))
  on('mcp.call', ($, e) => {
    expect(e.args.redact).toBe(undefined)
    commands.push(String(e.args.cmd))
    return reply(output)
  })
  for (const pages of ['', '1-', '0', '2-1', '1-21', ' 1', '1,2', '-1', '1;pwd', '1\n2', '9'.repeat(32)]) {
    expect((await $.tool.run({ ...pdf, pages })).deny).toContain('页码')
  }
  expect(commands).toEqual([])
  expect((await $.tool.run(pdf)).result).toMatchObject({ type: 'text', file: { startLine: 1, numLines: 3, totalLines: 3 } })
  for (const part of ['umask 077', 'mktemp -d', `trap 'rm -rf "$d"' EXIT`, `trap 'exit 1' HUP INT TERM`, `head -c 2097153 < '/a.PDF' > "$d/in.pdf"`,
    'wc -c < "$d/in.pdf"', '2097152', 'head -c 5 < "$d/in.pdf"', '%PDF-', 'command -v pdftotext',
    'pdftotext -f 1 -l 10 "$d/in.pdf" "$d/out.txt" || exit $?', 'LC_ALL=C awk']) expect(commands[0]).toContain(part)
  expect(commands[0]).not.toContain("wc -c < '/a.PDF'")
  model = 'claude-main'
  expect((await $.tool.run({ ...pdf, agentId: 'sub' })).result).toMatchObject({ type: 'text' })
  expect(commands.pop()).toContain('-f 1 -l 10')
  for (const [pages, range] of [['3', '3-3'], ['2-21', '2-21']] as const) {
    expect((await $.tool.run({ ...pdf, pages })).result).toMatchObject({ file: {
      content: `[以下为远端 pdftotext 提取的第 ${range} 页纯文本，不含图片和版式]\na\n<redacted>`,
    } })
    expect(commands.pop()).toContain(`-f ${range.replace('-', ' -l ')}`)
  }
  output = 'exit=0\n1 1\n' + '字'.repeat(32000)
  const r = await $.tool.run({ ...pdf, pages: '1' })
  expect(r.result).toMatchObject({ file: { truncatedByTokenCap: true } })
  const content = (r.result as { file: { content: string } }).file.content
  expect(new TextEncoder().encode(content).length <= 95000).toBe(true)
  expect(content).not.toContain('\uFFFD')
  output = 'exit=0\n2 2\n \n\f'
  expect((await $.tool.run({ ...pdf, pages: '1' })).deny).toContain('扫描件')
  for (const reason of ['没有安装 pdftotext', '文件没有 %PDF- 开头']) {
    output = `exit=1\n[stderr]\n${reason}`
    expect((await $.tool.run({ ...pdf, pages: '1' })).deny).toContain(reason)
  }
})

test('不可遍历目录保留内核报错和提权提示，能判断为管道的文件不尝试打开', async ($, on) => {
  let error = 'Permission denied'
  on('mcp.call', (_, e) => {
    const cmd = String(e.args.cmd)
    expect(cmd).toContain('elif [ -e ')
    expect(cmd).toContain('] && [ ! -f ')
    expect(cmd).toContain("then echo '不是普通文件' >&2; exit 1; else")
    expect(cmd).toContain("< '/private/")
    return reply(`exit=1\n[stderr]\n${error}`)
  })
  const run = (name: string) => $.tool.run({ ...pdf, file_path: `/ssh/web/private/${name}`, pages: '1' })
  for (const name of ['note.txt', 'note.ipynb']) expect((await run(name)).deny).toContain(`/ssh-sudo/web/private/${name}`)
  expect((await run('image.png')).deny).toContain('先用 exec 复制')
  expect((await run('paper.pdf')).deny).toContain('Permission denied')
  for (error of ['No such file or directory', '不是普通文件']) {
    expect((await run('file')).deny).toBe(`读不到 web:/private/file。exit=1\n[stderr]\n${error}`)
  }
})

test('PDF 和笔记本在打码前去掉截断点残缺的非空白词元', async ($, on) => {
  const commands: string[] = []
  on('mcp.call', (_, e) => {
    commands.push(String(e.args.cmd))
    return reply(e.args.sudo ? 'exit=0\nNB 1 1 1\nCELL code a python - 1\nSOURCE 2\nsafe \n[已截断]\nOUT stream 2\nsafe \n[已截断]\nNB_END'
      : 'exit=0\n1 1 cut\nsafe ')
  })
  const result = await $.tool.run({ ...pdf, pages: '1' })
  expect(result.result).toMatchObject({ file: { truncatedByTokenCap: true } })
  const awk = commands.pop()!
  expect(awk).toContain('substr($0, left + 1, 1)')
  expect(awk).toContain(String.raw`sub(/[^ \t\r\n]+$/, "", s)`)
  expect((await $.tool.run(notebook)).result).toMatchObject({ file: { cells: [
    { source: 'safe \n[已截断]', outputs: [{ text: 'safe \n[已截断]' }] },
  ] } })
  const script = commands.pop()!
  expect(script).toContain('s[len(p):len(p)+1].isspace()')
  expect(script).toContain(String.raw`re.sub(r'(?<!\S)\S+\Z', '', p)`)
})

test('ipynb 截断点刚好落在换行后，保留换行前 65903 字符的完整行', async ($, on) => {
  const first = 'a'.repeat(65903)
  on('mcp.call', (_, e) => {
    expect(e.args.cmd).toContain('if p and not p[-1].isspace() and not s[len(p):len(p)+1].isspace():')
    return reply(`exit=0\nNB 1 1 1\nCELL code a python - 0\nSOURCE 3\n${first}\n\n[已截断]\nNB_END`)
  })
  expect((await $.tool.run(notebook)).result).toMatchObject({ file: { cells: [{ source: `${first}\n\n[已截断]` }] } })
})

test('ipynb 输出完整放得下 6000 字节日志和 1 字节结果时不省略尾项', async ($, on) => {
  const log = 'a'.repeat(6000)
  on('mcp.call', (_, e) => {
    expect(e.args.cmd).toContain('if len(chunk) > budget:')
    return reply(`exit=0\nNB 1 1 1\nCELL code id python 1 2\nSOURCE 1\nx\nOUT stream 1\n${log}\nOUT execute_result 1\n1\nNB_END`)
  })
  expect((await $.tool.run(notebook)).result).toMatchObject({ file: { cells: [
    { outputs: [{ output_type: 'stream', text: log }, { output_type: 'execute_result', text: '1' }] },
  ] } })
})

test('ipynb 保留六项短异常堆栈，超出输出预算才标记截断', async ($, on) => {
  const firstFive = 'Error: bad\nline 1\nline 2\nline 3\nline 4\nline 5'
  const short = `${firstFive}\nline 6`, cut = `${firstFive}\n\n[已截断]`
  on('mcp.call', (_, e) => {
    expect(e.args.cmd).toContain("for x in items(o.get('traceback'))]")
    // 第二个单元格的第六项是 7000 个连续的 x，截断时会丢弃这个不完整的词。
    return reply(`exit=0\nNB 2 1 2\nCELL code a python - 1\nSOURCE 1\nx\nOUT error 7\n${short}\n` +
      `CELL code b python - 2\nSOURCE 1\ny\nOUT error 8\n${cut}\nOUT stream 1\n[已省略后续输出]\nNB_END`)
  })
  expect((await $.tool.run(notebook)).result).toMatchObject({ file: { cells: [
    { outputs: [{ output_type: 'error', text: short }] },
    { outputs: [{ output_type: 'error', text: cut }, { output_type: 'stream', text: '[已省略后续输出]' }] },
  ] } })
})

test('PDF 按行数保留正文中的 [stderr]，打码后仍保留远端截断标记，失败保留退出码', async ($, on) => {
  let output = 'exit=0\n3 3\nbefore\n[stderr]\nafter\n[stderr]\nwarning'
  on('mcp.call', () => reply(output))
  const run = () => $.tool.run({ ...pdf, pages: '2' })
  expect((await run()).result).toMatchObject({ file: {
    content: '[以下为远端 pdftotext 提取的第 2-2 页纯文本，不含图片和版式]\nbefore\n[stderr]\nafter', numLines: 4,
  } })
  output = 'exit=0\n9 1 cut\n<redacted>'
  expect((await run()).result).toMatchObject({ file: { numLines: 2, totalLines: 10, truncatedByTokenCap: true } })
  output = 'exit=0\n3 3\nbefore\n...[中间省略 42 字符]...\nafter'
  expect((await run()).result).toMatchObject({ file: { truncatedByTokenCap: true } })
  output = 'exit=3\n[stderr]\nCommand Line Error: Incorrect password'
  expect((await run()).deny).toBe(`读不到 web:/a.PDF。${output}`)
  output = 'exit=0\ntoo_big'
  expect((await run()).deny).toContain('2 MiB')
})

const frame = `NB 4 2 2
CELL markdown abc python - 0
SOURCE 2
一行
NB_END
CELL code cell-3 python 5 3
SOURCE 2
print('a')

OUT stream 1
<redacted>
OUT error 2
Error: bad
line 1
OUT display_data 1
[已省略富媒体输出]
NB_END`

test('远端 ipynb 使用 sudo 和默认打码，按单元格分页，保留源代码换行和纯文本输出', async ($, on) => {
  let output = `exit=0\n${frame}\n[stderr]\nwarning`
  const inputs: Record<string, unknown>[] = []
  on('mcp.call', ($, e) => {
    expect(e.server).toBe('remote-ssh')
    expect(e.tool).toBe('exec')
    inputs.push(e.args)
    return reply(output)
  })
  expect((await $.tool.run({ ...notebook, offset: 2, limit: 2 })).result).toEqual({ type: 'notebook', file: {
    filePath: notebook.file_path, part: { firstCell: 2, totalCells: 4 }, cells: [
      { cellType: 'markdown', cell_id: 'abc', source: '一行\nNB_END' },
      { cellType: 'code', cell_id: 'cell-3', source: "print('a')\n", language: 'python', execution_count: 5,
        outputs: [{ output_type: 'stream', text: '<redacted>' }, { output_type: 'error', text: 'Error: bad\nline 1' },
          { output_type: 'display_data', text: '[已省略富媒体输出]' }] },
    ],
  } })
  const input = inputs.pop()!
  expect(input).toMatchObject({ host: 'web', max_chars: 100000, sudo: true })
  expect(input.redact).toBe(undefined)
  for (const part of ['command -v python3', '2097152', "'/a.ipynb' 2 2", 'json.loads', 'NB_END', 'text/plain', '6144', '75000']) expect(input.cmd).toContain(part)
  output = 'exit=0\nNB 0 1 0\nNB_END'
  const file_path = '/ssh/web/a.ipynb'
  expect((await $.tool.run({ ...notebook, file_path })).result).toEqual({ type: 'notebook', file: { filePath: file_path, cells: [] } })
  expect(inputs[0]!.sudo).toBe(undefined)
  expect(inputs[0]!.cmd).toContain("'/a.ipynb' 1 50")
  await $.tool.run({ ...notebook, limit: 500 })
  expect(inputs.pop()!.cmd).toContain("'/a.ipynb' 1 200")
})

test('ipynb 拒绝无效帧、截断、缺 Python 和超过 2 MiB 的文件', async ($, on) => {
  let output = ''
  on('mcp.call', () => reply(output))
  const run = () => $.tool.run({ ...notebook, offset: 2, limit: 2 })
  for (const broken of [frame.slice(0, -6), frame.replace('NB 4', 'NB ?'), frame.replace('NB 4 2', 'NB 4 3'),
    frame.replace('SOURCE 2', 'SOURCE 4'), frame.replace('OUT error 2', 'OUT error 1'), frame.replace('一行', '...[中间省略 5 字符]...')]) {
    output = `exit=0\n${broken}`
    expect((await run()).deny).toContain('截断')
  }
  output = 'exit=1\n[stderr]\n远端没有安装 python3，无法读取 ipynb。'
  expect((await run()).deny).toContain('没有安装 python3')
  output = 'exit=0\ntoo_big'
  expect((await run()).deny).toContain('2 MiB')
})

test('ipynb 在限制页大小之前校验原始 offset、limit，无效参数不发到远端', async ($, on) => {
  let calls = 0
  on('mcp.call', () => { calls++; return reply('exit=0\nNB 0 1 0\nNB_END') })
  for (const value of [-2, 0, 200.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    for (const input of [{ offset: value }, { limit: value }]) {
      expect((await $.tool.run({ ...notebook, ...input })).deny).toContain('正整数')
    }
  }
  expect(calls).toBe(0)
})

test('ipynb 区分正文里的省略示例和真实截断，保留超长首单元格与后续输出提示', async ($, on) => {
  const source = '示例：...[中间省略 12 字符]...\n[已截断]'
  let output = `exit=0\nNB 2 1 1\nCELL code a python - 1\nSOURCE 2\n${source}\nOUT stream 1\n[已省略后续输出]\nNB_END`
  on('mcp.call', () => reply(output))
  expect((await $.tool.run(notebook)).result).toMatchObject({ file: {
    cells: [{ source, outputs: [{ output_type: 'stream', text: '[已省略后续输出]' }] }], part: { firstCell: 1, totalCells: 2 },
  } })
  output = 'exit=0\nNB 1 1 0\nNB_END'
  expect((await $.tool.run(notebook)).deny).toContain('格式不正确')
  output = 'exit=1\n[stderr]\nipynb 单元格格式无效。'
  expect((await $.tool.run(notebook)).deny).toContain('ipynb 单元格格式无效。')
  output = 'exit=0\nNB 1 1 1\nCELL code cell-1 python - 0\nSOURCE 1\n\nNB_END'
  expect((await $.tool.run(notebook)).result).toMatchObject({ file: { cells: [{ source: '', language: 'python', execution_count: null }] } })
})
