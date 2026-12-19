import type { Register, TurnStepInputChunk, TurnStepToolChunk } from 'claude-code'

const FILE_WRITE = 'mcp__remote-ssh__file_write'
const MAX_IMAGE = 3 * 1024 * 1024
const MAX_TEXT = 95000
// 图片按内容开头的 base64 认类型：扩展名和内容对不上时接口会拒收，整个会话就接不下去了。
const IMAGES = [['iVBORw0KGgo', 'image/png'], ['/9j/', 'image/jpeg'], ['R0lGOD', 'image/gif'], ['UklGR', 'image/webp']] as const
const known = new Set<string>()
const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

function remote(filePath: string) {
  const m = /^\/ssh(-sudo)?\/([^/]+)(\/.*)$/.exec(filePath)
  return m && { host: m[2]!, path: m[3]!, ...(m[1] ? { sudo: true } : {}) }
}

function fileWrite(tool: string, json: string) {
  const input = JSON.parse(json)
  const at = remote(input.file_path)
  if (!at) return
  if (tool === 'Write') {
    const create = !known.has(at.host + at.path)
    return { ...at, content: input.content, ...(create ? { mode: 'create' } : {}) }
  }
  if (input.old_string === '') return { ...at, content: input.new_string, mode: 'create' }
  // 内置 Edit 也认字符串写法，"false" 不能当成真。
  const all = String(input.replace_all) === 'true'
  return { ...at, edits: [{ old: input.old_string, new: input.new_string, ...(all ? { all } : {}) }] }
}

function textCommand(p: string, start: number, limit: number) {
  // C 语言环境下 awk 按字节计数，NR 也包含末尾没有换行的那一行。文件以换行结尾时多算一个空行，和内置 Read 一样。
  return `if od -An -v -N 8192 -t u1 < ${p} | grep -qw 0; then echo binary; else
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

export const register: Register = on => {
  // 内置 Edit 会先检查本机文件，得在工具调用成形前换掉。
  on('turn.step', async function* ($, e, next) {
    const held = new Map<number, { head: TurnStepToolChunk; parts: TurnStepInputChunk[]; json: string; remote: boolean }>()
    const stream = next(e)
    for await (const c of stream) {
      if (c.kind === 'input') {
        const h = held.get(c.index)
        if (!h) { yield c; continue }
        h.parts.push(c)
        h.json += c.json
        if (h.remote) continue
        const path = /"file_path"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(h.json)?.[1]
        if (!path) continue
        try { h.remote = !!remote(JSON.parse(path)) } catch { continue }
        if (!h.remote) {
          held.delete(c.index)
          yield h.head
          yield* h.parts
        }
        continue
      }
      for (const [index, { head, parts, json }] of held) {
        let args
        try { args = fileWrite(head.name, json) } catch { if (c.kind !== 'stop') continue }
        held.delete(index)
        yield args ? { ...head, name: FILE_WRITE } : head
        if (args) yield { kind: 'input', index, json: JSON.stringify(args) }
        else yield* parts
      }
      if (c.kind === 'tool' && (c.name === 'Edit' || c.name === 'Write')) {
        held.set(c.index, { head: c, parts: [], json: '', remote: false })
      } else yield c
    }
    return stream.result
  })

  on('tool.run', { tool: 'Read' }, async ($, e, next) => {
    const at = remote(e.file_path)
    if (!at) return next(e)
    const { host, path, sudo } = at
    const p = quote(path), start = Math.max(1, e.offset ?? 1), label = `${host}:${path}`
    const image = /\.(png|jpe?g|gif|webp)$/i.test(path)
    // 图片也先经 exec 核对别名，不能把未经核对的主机名直接交给 ssh。后面取图的 ssh 没有 sudo，这一步也不用。
    const read = image ? `wc -c < ${p}` : textCommand(p, start, e.limit ?? 2000)
    const r = await $.mcp.call('remote-ssh', 'exec', {
      host, ...(sudo && !image ? { sudo } : {}), max_chars: 100000, cmd: `if [ -d ${p} ]; then echo directory; else : < ${p} || exit 1; ${read}; fi`,
    })
    const out = r.content.map(c => c.type === 'text' ? c.text : '').join('')
    const [status, first = '', ...lines] = out.split('\n')
    if (r.isError || status !== 'exit=0') {
      return { deny: `读不到 ${label}。${out}${sudo && image ? '\n图片只能用登录用户读，先用 exec 复制到它能读的地方。' : ''}` }
    }
    if (first === 'directory') return { deny: '这是目录，列目录用 exec 跑 ls。' }
    if (first === 'binary') return { deny: '这是二进制文件，用 exec 处理。' }
    // 登录时往标准输出打印过东西，认不出大小和行数，把原文交给模型。
    if (!/^\d+( \d+( cut)?)?$/.test(first)) return { deny: `读不到 ${label}。${out}` }
    if (image) {
      const size = Number(first)
      if (size > MAX_IMAGE) return { deny: `${label} 有 ${(size / 1048576).toFixed(1)} MB，图片最多读 3 MB，先在主机上缩小。` }
      const got = await $.process.run(['ssh', '-o', 'BatchMode=yes', '--', host, `base64 < ${p} | tr -d '\\n'`], { timeoutMs: 120000 })
      if (got.exitCode !== 0) return { deny: `读不到 ${label}。${got.stderr}` }
      const type = IMAGES.find(([head]) => got.stdout.startsWith(head))?.[1]
      if (!type) return { deny: `${label} 的内容不是 png、jpg、gif 或 webp 图片，用 exec 处理。` }
      if (type === 'image/png') {
        const b = atob(got.stdout.slice(0, 32))
        const side = (i: number) => [0, 1, 2, 3].reduce((n, k) => n * 256 + b.charCodeAt(i + k), 0)
        const w = side(16), h = side(20)
        if (Math.max(w, h) > 8000) return { deny: `${label} 是 ${w}×${h}，边长最多 8000，先在主机上缩小。` }
      }
      return { result: { type: 'image', file: { base64: got.stdout, type, originalSize: size } } }
    }
    // 文件内容后面可能接着 [stderr]，比如登录时的 setlocale 警告，只取 awk 打印的那几行。
    const [total, count, capped] = first.split(' ')
    lines.splice(Number(count))
    // exec 打码后文本可能变长，甚至已经省略了中间几行。
    const encoder = new TextEncoder()
    let bytes = 0
    const end = lines.findIndex(line => {
      bytes += encoder.encode(line).length + 1
      return bytes > MAX_TEXT + 1 || /^\.\.\.\[中间省略 \d+ 字符\]\.\.\.$/.test(line)
    })
    if (end >= 0) lines.length = end
    const totalLines = Number(total), cut = end >= 0 || !!capped
    if (cut && !lines.length) return { deny: `${label} 第 ${start} 行超过 95 KB，用 exec 取其中一段。` }
    const content = lines.join('\n')
    // 打过码的，以及不是 UTF-8、读成乱码的，写回去会毁掉原文。
    if (start === 1 && lines.length === totalLines && !cut && !/<redacted>|\uFFFD/.test(content)) known.add(host + path)
    return { result: { type: 'text', file: {
      filePath: e.file_path, content, numLines: lines.length, startLine: start, totalLines, ...(cut ? { truncatedByTokenCap: true } : {}),
    } } }
  // 出错时不能落回内置 Read，它会去本机找，然后说文件不存在。
  }).catch(($, e, next) => remote(e.file_path) ? { deny: `读不到 ${e.file_path}。${next.error.message}` } : next(e))

  on('tool.run', { tool: FILE_WRITE }, async ($, e, next) => {
    const r = await next(e)
    if (e.content !== undefined && e.mode !== 'append' && !r.isError && !r.deny) known.add(`${e.host}${e.path}`)
    return r
  })

  // /clear 之后进程还在，新会话没读过的文件不能算读过。
  on('session.end', ($, e, next) => { known.clear(); return next(e) })

  on('prompt.compose', async ($, e, next) => {
    const r = await next(e)
    if (!e.tools.includes(FILE_WRITE)) return r
    return { sections: [...r.sections, { id: 'remote-files:paths', scope: 'session', text:
      '~/.ssh/config 里那些主机上的文件可以直接用 Read、Edit、Write 读写，不要先拉到本机。路径写 /ssh/<别名>/<绝对路径>，如 /ssh/web1/etc/nginx/nginx.conf；要 root 权限写 /ssh-sudo/<别名>/<绝对路径>。已有文件优先用 Edit，没读全的文件不能用 Write 整份覆盖。远端的 Edit、Write 在记录里显示为 file_write，那就是改完了，不要再改一次。Grep、Glob 不认这种路径，搜索用 exec。' }] }
  })
}
