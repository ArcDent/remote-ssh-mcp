import type { EngineInterface, ToolCallInput, ToolCallResult } from 'claude-code'
import { quote } from './remote-command.ts'

type Read = Extract<ToolCallInput, { tool: 'Read' }>
type Address = { host: string, path: string, sudo?: boolean }
type Answer = Exclude<ToolCallResult<'Read'>, { isError: true }>
const MAX_IMAGE = 3 * 1024 * 1024
const MAX_DOCUMENT = 2 * 1024 * 1024
const MAX_TEXT = 95000
const encoder = new TextEncoder()
const omitted = /^\.\.\.\[中间省略 \d+ 字符\]\.\.\.$/

async function execRead($: EngineInterface, { host, path, sudo }: Address, read: string, maxBytes?: number) {
  const p = quote(path)
  const size = maxBytes ? `size=$(wc -c < ${p}) || exit 1
[ "$size" -le ${maxBytes} ] || { echo too_big; exit; }` : ''
  const r = await $.mcp.call('remote-ssh', 'exec', {
    host, ...(sudo ? { sudo: true } : {}), max_chars: 100000,
    cmd: `if [ -d ${p} ]; then echo directory; elif [ -e ${p} ] && [ ! -f ${p} ]; then echo '不是普通文件' >&2; exit 1; else
${size}
${read}
fi`,
  })
  const out = r.content.map(c => c.type === 'text' ? c.text : '').join('')
  const [status, ...lines] = out.split('\n'), label = `${host}:${path}`
  if (r.isError || status !== 'exit=0') {
    const hint = !out.includes('Permission denied') || sudo ? '' : maxBytes === MAX_IMAGE
      ? '\n图片只能用登录用户读，先用 exec 复制到它能读的地方。'
      : /\.pdf$/i.test(path) ? '' : `\n要 root 权限就读 /ssh-sudo/${host}${path}。`
    return { deny: `读不到 ${label}。${out}${hint}` }
  }
  if (lines[0] === 'directory') return { deny: '这是目录，列目录用 exec 跑 ls。' }
  if (lines[0] === 'too_big') return { deny: `${label} 超过 ${maxBytes === MAX_IMAGE ? 3 : 2} MiB，不能直接读取。` }
  return { lines, out }
}

// 先通过 exec 核对别名，再取原始字节。两次读取之间文件可能变大或缩小。
async function readRemoteBinary($: EngineInterface, host: string, path: string, maxBytes: number) {
  const check = await execRead($, { host, path }, `echo "$size"`, maxBytes)
  if (!check.lines) return check
  const size = check.lines[0]?.trim() ?? '', label = `${host}:${path}`
  if (!/^\d+$/.test(size)) return { deny: `读不到 ${label}。${check.out}` }
  if (Number(size) > maxBytes) return { deny: `${label} 超过 ${maxBytes / 1048576} MiB，不能直接读取。` }
  const p = quote(path)
  const got = await $.process.run(['ssh', '-T', '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ControlPersist=no',
    '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-o', 'ConnectionAttempts=1', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '--', host,
    `[ -f ${p} ] && : < ${p} || exit 1; head -c ${maxBytes + 1} < ${p} | base64 | tr -d '\\r\\n'`], { timeoutMs: 120000 })
  if (got.exitCode !== 0) return { deny: `读不到 ${label}。${got.stderr}` }
  const base64 = got.stdout
  if (got.isStdoutTruncated || base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) {
    return { deny: `${label} 的 base64 数据被截断或格式不正确。` }
  }
  const originalSize = base64.length / 4 * 3 - (base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0)
  if (originalSize > maxBytes || originalSize !== Number(size)) return { deny: `${label} 读取期间文件大小变化或数据被截断，请重新读取。` }
  return { base64, originalSize }
}

async function image($: EngineInterface, { host, path }: Address): Promise<Answer> {
  const got = await readRemoteBinary($, host, path, MAX_IMAGE)
  if ('deny' in got) return got
  const b = atob(got.base64.slice(0, 32)), label = `${host}:${path}`
  const type = b.startsWith('\x89PNG\r\n\x1a\n') && b.length >= 24 ? 'image/png'
    : b.startsWith('\xff\xd8\xff') ? 'image/jpeg' : /^GIF8[79]a/.test(b) ? 'image/gif'
    : b.startsWith('RIFF') && b.slice(8, 12) === 'WEBP' ? 'image/webp' : undefined
  if (!type) return { deny: `${label} 的内容不是 png、jpg、gif 或 webp 图片，用 exec 处理。` }
  if (type === 'image/png') {
    const side = (i: number) => [0, 1, 2, 3].reduce((n, k) => n * 256 + b.charCodeAt(i + k), 0)
    const w = side(16), h = side(20)
    if (Math.max(w, h) > 8000) return { deny: `${label} 是 ${w}×${h}，边长最多 8000，先在主机上缩小。` }
  }
  return { result: { type: 'image', file: { base64: got.base64, originalSize: got.originalSize, type } } }
}

async function pdf($: EngineInterface, e: Read, at: Address): Promise<Answer> {
  if (at.sudo) return { deny: 'PDF 暂不支持通过 /ssh-sudo/ 读取。' }
  const filePath = e.file_path, invalid = { deny: 'PDF 页码请写 3 或 1-5，从第 1 页起，每次最多 20 页。' }
  let from = 1, to = 10
  if (e.pages !== undefined) {
    if (!/^\d+(-\d+)?$/.test(e.pages)) return invalid
    const [a, b = a] = e.pages.split('-')
    from = Number(a); to = Number(b)
    if (!Number.isSafeInteger(to) || from < 1 || to < from || to - from >= 20) return invalid
  } else if (!e.agentId && /(?:^|[./:])claude-/i.test(await $.session.model())) {
    const got = await readRemoteBinary($, at.host, at.path, MAX_DOCUMENT)
    if ('deny' in got) return got
    if (!atob(got.base64.slice(0, 12)).startsWith('%PDF-')) return { deny: '文件没有 %PDF- 开头，不是有效的 PDF。' }
    return { result: { type: 'pdf', file: { filePath, base64: got.base64, originalSize: got.originalSize } } }
  }
  const heading = `[以下为远端 pdftotext 提取的第 ${from}-${to} 页纯文本，不含图片和版式]\n`
  const budget = MAX_TEXT - encoder.encode(heading).length
  // 只打开一次原文件，大小、魔数和提取都针对这份有上限的副本。
  const r = await execRead($, at, `umask 077
d=$(mktemp -d "\${TMPDIR:-/tmp}/.mcp-pdf.XXXXXX") || exit 1
trap 'rm -rf "$d"' EXIT
trap 'exit 1' HUP INT TERM
head -c ${MAX_DOCUMENT + 1} < ${quote(at.path)} > "$d/in.pdf" || exit 1
[ "$(wc -c < "$d/in.pdf")" -le ${MAX_DOCUMENT} ] || { echo too_big; exit 0; }
[ "$(head -c 5 < "$d/in.pdf")" = '%PDF-' ] || { echo '文件没有 %PDF- 开头，不是有效的 PDF。' >&2; exit 1; }
command -v pdftotext >/dev/null || { echo '远端没有安装 pdftotext，无法提取 PDF 文本。' >&2; exit 1; }
pdftotext -f ${from} -l ${to} "$d/in.pdf" "$d/out.txt" || exit $?
LC_ALL=C awk -v left=${budget} '
  !cut {
    if (length($0) > left) {
      cut = 1
      if (left > 0) {
        s = substr($0, 1, left)
        if (substr($0, left + 1, 1) ~ /[^ \\t\\r\\n]/) sub(/[^ \\t\\r\\n]+$/, "", s)
        lines[++n] = s
      }
    } else { lines[++n] = $0; left -= length($0) + 1 }
  }
  END {
    printf "%d %d%s\\n", NR, n, cut ? " cut" : ""; for (i = 1; i <= n; i++) print lines[i]
  }
' < "$d/out.txt"`)
  if (!r.lines) return r
  const frame = textFrame(r.lines)
  if (!frame) return { deny: `读不到 ${filePath}。${r.out}` }
  const extracted = frame.lines.join('\n')
  if (!extracted.trim()) return { deny: frame.cut ? '提取的 PDF 文本被截断，请缩小页码范围。' : '没有提取到文本，PDF 可能是扫描件或没有文本层。' }
  const bytes = encoder.encode(extracted)
  const cut = frame.cut || bytes.length > budget
  const content = heading + new TextDecoder().decode(bytes.subarray(0, budget)).replace(/\uFFFD$/, '')
  const numLines = content.split('\n').length
  return { result: { type: 'text', file: { filePath, content, numLines, startLine: 1, totalLines: Math.max(numLines, frame.totalLines + 1),
    ...(cut ? { truncatedByTokenCap: true } : {}) } } }
}

// 用行数分隔原文，避免 exec 压缩 JSON 或把正文中的分隔符当作帧头。
const notebookScript = String.raw`import json, re, sys
path, first, limit = sys.argv[1:]
first, limit = int(first), int(limit)
with open(path, 'rb') as f:
    raw = f.read(2097153)
if len(raw) > 2097152:
    sys.exit('ipynb 超过 2 MiB。')
try:
    nb = json.loads(raw.decode('utf-8'))
except (ValueError, RecursionError):
    sys.exit('ipynb 不是有效的 UTF-8 JSON。')
if not isinstance(nb, dict) or nb.get('nbformat') != 4 or not isinstance(nb.get('cells'), list):
    sys.exit('需要带 cells 列表的 nbformat 4 笔记本。')
cells = nb['cells']

def mapping(value):
    return value if isinstance(value, dict) else {}

def items(value):
    return value if isinstance(value, list) else []

meta = mapping(nb.get('metadata'))
lang = mapping(meta.get('language_info')).get('name') or mapping(meta.get('kernelspec')).get('language')

def field(value, default):
    return value if isinstance(value, str) and re.fullmatch(r'[\w.+#-]{1,64}', value) else default

def text(value):
    if isinstance(value, list):
        return ''.join(str(x) for x in value)
    return value if isinstance(value, str) else ''

def outputs(cell):
    for o in items(cell.get('outputs')):
        if not isinstance(o, dict):
            continue
        kind = o.get('output_type')
        if kind == 'stream':
            yield kind, text(o.get('text', ''))
        elif kind == 'error':
            summary = text(o.get('ename')) + ': ' + text(o.get('evalue'))
            yield kind, '\n'.join([summary] + [str(x) for x in items(o.get('traceback'))])
        elif kind in ('execute_result', 'display_data'):
            data = mapping(o.get('data'))
            if 'text/plain' in data:
                yield kind, text(data['text/plain'])
            if data.keys() - {'text/plain'}:
                yield kind, '[已省略富媒体输出]'
    if cell.get('attachments'):
        yield 'display_data', '[已省略富媒体输出]'

def frame(tag, s, budget=None):
    b = s.encode('utf-8', 'replace')
    if budget is not None and len(b) > budget - 64:
        p = b[:budget-96].decode('utf-8', 'ignore')
        if p and not p[-1].isspace() and not s[len(p):len(p)+1].isspace():
            p = re.sub(r'(?<!\S)\S+\Z', '', p)
        b = (p + '\n[已截断]').encode()
    return (tag + ' ' + str(b.count(b'\n') + 1) + '\n').encode() + b + b'\n'

def output_frames(cell):
    budget, chunks = 6144, []
    for typ, value in outputs(cell):
        tag = 'OUT ' + typ
        chunk = frame(tag, value)
        if len(chunk) > budget:
            more = frame('OUT stream', '[已省略后续输出]')
            while budget < len(more):
                tag, value, previous = chunks.pop()
                budget += len(previous)
            if budget >= len(more) + 96:
                chunks.append((tag, value, frame(tag, value, budget - len(more))))
            return [c for _, _, c in chunks] + [more]
        chunks.append((tag, value, chunk))
        budget -= len(chunk)
    return [c for _, _, c in chunks]

parts, left = [], 75000
for i, cell in enumerate(cells[first-1:first-1+limit], first):
    if not isinstance(cell, dict):
        sys.exit('ipynb 单元格格式无效。')
    kind = cell.get('cell_type')
    if kind not in ('code', 'markdown', 'raw'):
        sys.exit('ipynb 单元格类型无效。')
    cid = field(cell.get('id'), 'cell-' + str(i))
    count = cell.get('execution_count')
    count = str(count) if type(count) is int and 0 <= count <= 9007199254740991 else '-'
    src = text(cell.get('source', ''))
    if kind != 'code' and cell.get('attachments'):
        src += '\n[已省略富媒体输出]'
    out = output_frames(cell) if kind == 'code' else []
    head = ('CELL %s %s %s %s %d\n' % (kind, cid, field(lang, 'python'), count, len(out))).encode()
    output = b''.join(out)
    budget = left - len(head) - len(output) if not parts else 66000
    body = frame('SOURCE', src, min(66000, budget))
    part = head + body + output
    if len(part) > left:
        break
    parts.append(part)
    left -= len(part)
header = 'NB %d %d %d\n' % (len(cells), first, len(parts))
sys.stdout.buffer.write(header.encode() + b''.join(parts) + b'NB_END\n')`

function notebookResult(lines: string[], filePath: string, start: number, limit: number): Answer {
  const invalid = { deny: '远端 ipynb 返回的数据被截断或格式不正确，请减少 limit 后重试。' }
  const head = /^NB (\d+) (\d+) (\d+)$/.exec(lines[0] ?? '')
  if (!head || lines.some(line => omitted.test(line))) return invalid
  const totalCells = Number(head[1]), firstCell = Number(head[2]), count = Number(head[3])
  if (!Number.isSafeInteger(totalCells) || firstCell !== start || count > limit || count > Math.max(0, totalCells - start + 1)
    || (!count && start <= totalCells)) return invalid
  let i = 1
  function take(n: number) {
    const text = lines.slice(i, i + n).join('\n')
    i += n
    return text
  }
  const cells = []
  for (let j = 0; j < count; j++) {
    const cell = /^CELL (code|markdown|raw) (\S+) (\S+) (-|\d+) (\d+)$/.exec(lines[i++] ?? '')
    const src = /^SOURCE ([1-9]\d*)$/.exec(lines[i++] ?? '')
    if (!cell || !src) return invalid
    const [, cellType, cell_id, language, runs, size] = cell
    const source = take(Number(src[1])), outputs = []
    for (let k = 0; k < Number(size); k++) {
      const output = /^OUT (stream|execute_result|display_data|error) ([1-9]\d*)$/.exec(lines[i++] ?? '')
      if (!output || cellType !== 'code') return invalid
      outputs.push({ output_type: output[1], text: take(Number(output[2])) })
    }
    cells.push({ cellType, cell_id, source, ...(cellType === 'code' ? {
      language, execution_count: runs === '-' ? null : Number(runs), ...(outputs.length ? { outputs } : {}),
    } : {}) })
  }
  if (lines[i++] !== 'NB_END' || (i < lines.length && lines[i] !== '[stderr]')) return invalid
  const partial = start !== 1 || cells.length !== totalCells
  return { result: { type: 'notebook', file: { filePath, cells, ...(partial ? { part: { firstCell, totalCells } } : {}) } } }
}

async function notebook($: EngineInterface, e: Read, at: Address): Promise<Answer> {
  if ([e.offset, e.limit].some(n => n !== undefined && (!Number.isSafeInteger(n) || n < 1))) {
    return { deny: 'ipynb 的 offset 和 limit 请用正整数。' }
  }
  const start = e.offset ?? 1, limit = Math.min(200, e.limit ?? 50)
  const r = await execRead($, at, `command -v python3 >/dev/null || { echo '远端没有安装 python3，无法读取 ipynb。' >&2; exit 1; }
python3 -I -S - ${quote(at.path)} ${start} ${limit} <<'PY'
${notebookScript}
PY`, MAX_DOCUMENT)
  return r.lines ? notebookResult(r.lines, e.file_path, start, limit) : r
}

function textCommand(p: string, start: number, limit: number) {
  // 先算摘要再读正文，文件在两步之间变化时，旧摘要会让覆盖被拒绝。
  // C 语言环境下 awk 按字节计数，NR 也包含末尾没有换行的那一行。文件以换行结尾时多算一个空行，和内置 Read 一样。
  return `: < ${p} || exit 1
if od -An -v -N 8192 -t u1 < ${p} | grep -qw 0; then echo binary; else
if command -v sha256sum >/dev/null; then
  sha=$(sha256sum < ${p}) || exit 1
  echo "\${sha%% *}"
fi
LC_ALL=C awk -v start=${quote(String(start))} -v limit=${quote(String(limit))} -v nl="$(tail -c 1 < ${p} | od -An -t u1)" '
  NR >= start && NR < start + limit && !cut {
    if (bytes + length($0) > ${MAX_TEXT}) cut = 1
    else { lines[++n] = $0; bytes += length($0) + 1 }
  }
  END {
    total = NR + (nl == 10)
    if (total > NR && total >= start && total < start + limit && !cut) lines[++n] = ""
    printf "%d %d%s\\n", total, n, cut ? " cut" : ""; for (i = 1; i <= n; i++) print lines[i]
  }
' < ${p}; fi`
}

// 只按行数取正文，不能把正文里独占一行的 [stderr] 当成错误输出的开头。
function textFrame(lines: string[]) {
  const head = /^(\d+) (\d+)( cut)?$/.exec(lines.shift() ?? '')
  if (!head) return
  const totalLines = Number(head[1]), count = Number(head[2])
  lines.splice(count)
  const end = lines.findIndex(line => omitted.test(line))
  if (end >= 0) lines.splice(end)
  return { lines, totalLines, cut: !!head[3] || end >= 0 || lines.length !== count }
}

export async function readRemote($: EngineInterface, e: Read, at: Address): Promise<Answer & { sha?: string }> {
  if (/\.pdf$/i.test(at.path)) return pdf($, e, at)
  if (/\.ipynb$/i.test(at.path)) return notebook($, e, at)
  if (/\.(png|jpe?g|gif|webp)$/i.test(at.path)) return image($, at)
  const start = Math.max(1, e.offset ?? 1), label = `${at.host}:${at.path}`
  const r = await execRead($, at, textCommand(quote(at.path), start, e.limit ?? 2000))
  if (!r.lines) return r
  if (r.lines[0] === 'binary') return { deny: '这是二进制文件，用 exec 处理。' }
  const sha = /^[0-9a-f]{64}$/.test(r.lines[0] ?? '') ? r.lines.shift() : undefined
  const frame = textFrame(r.lines)
  if (!frame) return { deny: `读不到 ${label}。${r.out}` }
  const { lines, totalLines } = frame
  let bytes = 0
  const end = lines.findIndex(line => {
    bytes += encoder.encode(line).length + 1
    return bytes > MAX_TEXT + 1
  })
  if (end >= 0) lines.length = end
  const cut = end >= 0 || frame.cut
  if (cut && !lines.length) return { deny: `${label} 第 ${start} 行超过 95 KB，用 exec 取其中一段。` }
  return { sha, result: { type: 'text', file: {
    filePath: e.file_path, content: lines.join('\n'), numLines: lines.length, startLine: start, totalLines,
    ...(cut ? { truncatedByTokenCap: true } : {}),
  } } }
}
