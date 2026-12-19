import type { Register } from 'claude-code'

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

/** 首尾没变的行当上下文。行号从 1 数起，插件不知道这几行在文件里的位置。 */
function patch(before: string, after: string) {
  const split = (s: string) => s === '' ? [] : s.replace(/\n$/, '').split('\n')
  const mark = (sign: string, lines: string[]) => lines.map(line => sign + line)
  const a = split(before), b = split(after), most = Math.min(a.length, b.length)
  let head = 0, tail = 0
  while (head < most && a[head] === b[head]) head++
  while (tail < most - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  const lines = [
    ...mark(' ', a.slice(0, head)), ...mark('-', a.slice(head, a.length - tail)),
    ...mark('+', b.slice(head, b.length - tail)), ...mark(' ', a.slice(a.length - tail)),
  ]
  return [{ oldStart: 1, oldLines: a.length, newStart: 1, newLines: b.length, lines }]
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
  // 内置 Edit、Write 一进 next 就检查本机文件，远端的要在这里应答。不能在 turn.step 里改名成 file_write：
  // 模型回看记录会以为用错了工具，一遍遍重改。
  on('tool.call', { tool: ['Edit', 'Write'] }, async ($, e, next) => {
    const at = remote(e.file_path)
    if (!at) return next(e)
    const create = e.tool === 'Edit' ? e.old_string === '' : !known.has(at.host + at.path)
    const change = e.tool === 'Write' ? { content: e.content } : create ? { content: e.new_string }
      : { edits: [{ old: e.old_string, new: e.new_string, ...(e.replace_all ? { all: true } : {}) }] }
    // $.agent.call 照模型自己调 file_write 那样确认权限；$.tool.call 会直接放行，不能用。
    const r = await $.agent.call({
      tool: FILE_WRITE, input: { ...at, ...change, ...(create ? { mode: 'create' } : {}) }, agentId: e.agentId,
    }, { signal: next.signal })
    if (r.deny !== undefined || r.isError) return { deny: r.deny ?? r.text ?? '' }
    const context = [r.text ?? '', ...(r.context ?? [])].filter(Boolean)
    return e.tool === 'Write'
      ? { context, result: { type: create ? 'create' : 'update', filePath: e.file_path, content: e.content, structuredPatch: [], originalFile: null } }
      : { context, result: {
        filePath: e.file_path, oldString: e.old_string, newString: e.new_string, originalFile: null,
        structuredPatch: patch(e.old_string, e.new_string), userModified: false, replaceAll: !!e.replace_all,
      } }
  // 出错时不能落回内置工具，它会去本机找，然后说文件不存在。
  }).catch(($, e, next) => remote(e.file_path) ? { deny: `改 ${e.file_path} 时出错，先用 Read 看改没改成。${next.error.message}` } : next(e))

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
      const hint = !out.includes('Permission denied') ? '' : image ? '\n图片只能用登录用户读，先用 exec 复制到它能读的地方。' : sudo ? '' : `\n要 root 权限就读 /ssh-sudo/${host}${path}。`
      return { deny: `读不到 ${label}。${out}${hint}` }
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

  // 和 CLAUDE.md 一起放进第一条消息，放系统提示里 deepseek 会当没看到。工具用法在服务说明里也有，这里去掉的话它会改用 exec。
  on('prompt.context', async ($, e, next) => {
    const r = await next(e)
    // 服务可能还没连上，先等它，再看开了哪些工具。
    if (!(await $.mcp.connect('remote-ssh')).isConnected) return r
    const tools = new Set((await $.tool.list()).map(t => t.name)), has = (tool: string) => tools.has(`mcp__remote-ssh__${tool}`)
    if (!has('file_write')) return r
    return { ...r, blocks: [...r.blocks, { name: 'remoteHosts', text: [
      '~/.ssh/config 里的主机已经由 remote-ssh 连好，不用先查怎么连。要碰这些主机就按下面选工具，不要在本机 Bash 里跑 ssh、scp、rsync：',
      '- 读写文件：Read、Edit、Write，路径写 /ssh/<别名>/<绝对路径>，如 /ssh/web1/etc/nginx/nginx.conf；要 root 权限写 /ssh-sudo/<别名>/<绝对路径>。不要用 exec 跑 cat、head、sed 代替，只有要带 after 或追加时才直接调 file_write。',
      has('pipe') && '- 传本机文件到主机，或在主机之间搬数据：pipe。',
      has('reboot') && '- 重启主机，包括进 BIOS：reboot。',
      has('firewall') && '- 看、改防火墙：firewall。',
      has('ssh_port') && '- 换 SSH 端口：ssh_port。',
      '- 其他命令，包括搜索文件：exec。',
      '没读全的文件不能用 Write 整份覆盖。',
    ].filter(Boolean).join('\n') }] }
  })
}
