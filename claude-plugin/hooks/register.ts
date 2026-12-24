import type { EngineInterface, McpToolCallInput, Register, ToolCallResult } from 'claude-code'
import { bashResult, parseBashRemote, parseMonitorRemote, receiverCommand } from './remote-command.ts'
import { readRemote } from './remote-read.ts'

const FILE_WRITE = 'mcp__remote-ssh__file_write'
const MONITOR_OPEN = 'mcp__remote-ssh__monitor_open'
const busy = { deny: '同一文件正在写入，请等写入完成后重新用 Read 读全再改。' }
const hide = () => ({ isOffered: false })

function normalizePath(path: string) {
  if (!path.startsWith('/')) return path
  // 上一级目录取决于远端的符号链接，不能在本机折叠 ..。
  return '/' + path.split('/').filter(part => part && part !== '.').join('/')
}

const fileKey = (host: string, path: string) => `${host}\0${normalizePath(path)}`
const readerKey = (key: string, agentId?: string) => `${key}\0${agentId ?? ''}`
const readOnly = (path: string) => /\.(pdf|ipynb)$/i.test(normalizePath(path))
/** 读全或写完的那一版；sha 为 null 表示远端没有 sha256sum。 */
type Version = { sha: string | null }
type WriteIntent = {
  key: string, epoch: number, content: string, sudo: boolean, create: boolean, callId?: string
  agentId?: string, version?: Version
}

function matchesWrite(intent: WriteIntent, e: McpToolCallInput) {
  return e.after === undefined && e.pswd === undefined && !e.conn && e.edits === undefined
    && e.agentId === intent.agentId && e.expect_sha === (intent.version?.sha ?? undefined)
    && e.content === intent.content && !!e.sudo === intent.sudo
    && (intent.create ? e.mode === 'create' : e.mode === undefined || e.mode === 'overwrite')
}

async function sha256(content: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content))
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('')
}

async function cancelChannel($: EngineInterface, socket: string, tokenFile: string) {
  await $.process.run(['node', `${$.plugin.root}/scripts/monitor-recv.mjs`, '--cancel', socket, tokenFile],
    { timeoutMs: 5000 }).catch(() => {})
}

function writeError(message: string) {
  return message
    .replace(/请?向用户要到密码后带 pswd 重试|请传 pswd/g, '请在 SSH_MCP_SUDO_PW_DIR 配置密码文件，或开启 showFileWrite 后显式传入密码')
    .replace(/请带 sudo: true 重试/g, '请改用 /ssh-sudo/ 开头的路径重试')
    .replace(/用 edits 改其中几处/g, '用 Edit 改其中几处')
    .replace(/(?<![\w/])edits\[\d+\]\.old\b/g, 'Edit 的 old_string')
    .replace(/(加|传) all: true/g, '$1 replace_all: true')
    .replace(/(调用?|用) (?:mcp__remote-ssh__)?file_write\b/g, '$1 Edit 或 Write')
}

function remote(filePath: string) {
  const m = /^\/ssh(-sudo)?\/([^/]+)(\/.*)$/s.exec(filePath)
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

export const register: Register = (on, options) => {
  const showFileWrite = options.showFileWrite === true
  const explain = (message: string) => showFileWrite ? message : writeError(message)
  // 读过哪一版按代理分开，写入时按文件一次撤销所有代理的资格。
  const known = new Map<string, Map<string | undefined, Version>>(), lastRead = new Map<string, number>()
  const fileSeq = new Map<string, number>(), activeWrites = new Set<string>()
  const callEpochs = new Map<string, number>()
  const pendingWrites = new Map<string, Set<WriteIntent>>()
  const writesById = new Map<string, WriteIntent>()
  const pendingMonitors = new Map<string, { command: string, askReason?: string }>()
  const pendingAskByCmd = new Map<string, string>()
  const commandOf = (input: unknown) => (input as { command?: string } | null)?.command ?? ''
  let seq = 0, sessionEpoch = 0
  on('tool.offer', { tool: MONITOR_OPEN }, hide).catch(hide)
  if (!showFileWrite) on('tool.offer', { tool: FILE_WRITE }, hide).catch(hide)

  // 内置 Edit、Write 一进 next 就检查本机文件，远端的要在这里应答。不能在 turn.step 里改名成 file_write：
  // 模型回看记录会以为用错了工具，一遍遍重改。
  on('tool.call', { tool: ['Edit', 'Write'] }, async ($, e, next) => {
    const at = remote(e.file_path)
    if (!at) return next(e)
    if (readOnly(at.path)) return { deny: '远端 PDF 和 ipynb 目前只读，不能直接用 Edit 或 Write 覆盖。' }
    const key = fileKey(at.host, at.path)
    if (activeWrites.has(key)) return busy
    const version = e.tool === 'Write' ? known.get(key)?.get(e.agentId) : undefined
    const create = e.tool === 'Edit' ? e.old_string === '' : !version
    const change = e.tool === 'Write' ? { content: e.content } : create ? { content: e.new_string }
      : { edits: [{ old: e.old_string, new: e.new_string, ...(e.replace_all ? { all: true } : {}) }] }
    const intent: WriteIntent | undefined = change.content !== undefined
      ? { key, epoch: sessionEpoch, content: change.content, sudo: !!at.sudo, create, agentId: e.agentId, version } : undefined
    const queue = pendingWrites.get(key) ?? new Set<WriteIntent>()
    if (intent) {
      queue.add(intent)
      pendingWrites.set(key, queue)
    }
    let r: ToolCallResult
    try {
      r = await $.agent.call({
        tool: FILE_WRITE, input: { ...at, ...change, ...(create ? { mode: 'create' } : version?.sha ? { expect_sha: version.sha } : {}) }, agentId: e.agentId,
      }, { signal: next.signal })
    } finally {
      if (intent) {
        if (intent.callId) writesById.delete(intent.callId)
        queue.delete(intent)
        if (!queue.size) pendingWrites.delete(key)
      }
    }
    if (r.deny !== undefined || r.isError) {
      return { deny: explain(r.deny ?? r.text ?? '') }
    }
    const context = [r.text ?? '', ...(r.context ?? [])].filter(Boolean)
    return e.tool === 'Write'
      ? { context, result: { type: create ? 'create' : 'update', filePath: e.file_path, content: e.content, structuredPatch: [], originalFile: null } }
      : { context, result: {
        filePath: e.file_path, oldString: e.old_string, newString: e.new_string, originalFile: null,
        structuredPatch: patch(e.old_string, e.new_string), userModified: false, replaceAll: !!e.replace_all,
      } }
  // 出错时不能落回内置工具，它会去本机找，然后说文件不存在。
  }).catch(($, e, next) => remote(e.file_path) ? { deny: `改 ${e.file_path} 时出错，先用 Read 看改没改成。${explain(next.error.message ?? '')}` } : next(e))

  on('tool.call', { tool: 'NotebookEdit' }, ($, e, next) => {
    if (/^\/ssh(-sudo)?\//.test(e.notebook_path)) return { deny: '远端 ipynb 目前暂不支持 NotebookEdit。' }
    return next(e)
  }).catch(($, e, next) => /^\/ssh(-sudo)?\//.test(e.notebook_path) ? { deny: '远端 ipynb 目前暂不支持 NotebookEdit。' } : next(e))

  on('tool.run', { tool: 'Read' }, async ($, e, next) => {
    const at = remote(e.file_path)
    if (!at) return next(e)
    const key = fileKey(at.host, at.path), epoch = sessionEpoch, current = ++seq
    const overlappedWrite = activeWrites.has(key), written = fileSeq.get(key), reader = readerKey(key, e.agentId)
    lastRead.set(reader, current)
    known.get(key)?.delete(e.agentId)
    const { sha, ...r } = await readRemote($, e, at)
    // 写入落盘前读到的完整内容也可能是旧版。别的代理同时在读不影响这次。
    if (!overlappedWrite && !activeWrites.has(key) && sessionEpoch === epoch && fileSeq.get(key) === written && lastRead.get(reader) === current
      && !readOnly(at.path) && r.result?.type === 'text') {
      const f = r.result.file
      if (f.startLine === 1 && f.numLines === f.totalLines && !f.truncatedByTokenCap && !/<redacted>|\uFFFD/.test(f.content)) {
        if (!known.has(key)) known.set(key, new Map())
        known.get(key)!.set(e.agentId, { sha: sha ?? null })
      }
    }
    return r
  }).catch(($, e, next) => remote(e.file_path) ? { deny: `读不到 ${e.file_path}。${next.error.message}` } : next(e))

  // 内部调用拥有自己的编号。独立 file_write 不能拿走等待授权的 Write 的记录。
  on('tool.call', { tool: FILE_WRITE }, async ($, e, next) => {
    const key = fileKey(String(e.host), String(e.path))
    if (activeWrites.has(key)) return busy
    if (next.origin.plugin === $.plugin.name && e.tool_use_id) {
      const queue = pendingWrites.get(key)
      const intent = queue && [...queue].find(item => !item.callId && matchesWrite(item, e))
      if (intent) {
        intent.callId = e.tool_use_id
        writesById.set(e.tool_use_id, intent)
      }
    }
    if (!e.tool_use_id) return next(e)
    callEpochs.set(e.tool_use_id, sessionEpoch)
    try {
      return await next(e)
    } finally {
      // 被拒绝的请求不会进入 tool.run，也要释放记录。
      callEpochs.delete(e.tool_use_id)
    }
  }).catch(() => ({ deny: '远端写入确认失败，请重新用 Read 读全后再 Write。' }))

  on('tool.run', { tool: FILE_WRITE }, async ($, e, next) => {
    const path = String(e.path ?? '')
    const key = fileKey(String(e.host), path), bound = writesById.get(e.tool_use_id)
    if (bound && (bound.key !== key || !matchesWrite(bound, e))) return { deny: '远端写入参数被意外改写，已拒绝执行。' }
    if (!path.startsWith('/')) return next(e)
    if (activeWrites.has(key)) return busy
    const matches = bound ? [bound] : [...(pendingWrites.get(key) ?? [])].filter(item => !item.callId && matchesWrite(item, e))
    if (matches.length && e.mode !== 'create') {
      const version = known.get(key)?.get(e.agentId)
      if (!version || !matches.some(item => item.epoch === sessionEpoch && item.version === version)) {
        return { deny: '写入等待确认期间文件读取状态已变化，请重新用 Read 读全后再 Write。' }
      }
    }
    const epoch = callEpochs.get(e.tool_use_id) ?? sessionEpoch, current = ++seq
    activeWrites.add(key)
    fileSeq.set(key, current)
    // Read 已确认远端没有 sha256sum 时，连续写入也不能要求它核对摘要。
    const canCheck = known.get(key)?.get(e.agentId)?.sha !== null
    known.delete(key)
    try {
      const r = await next(e)
      if (typeof e.content === 'string' && e.edits === undefined && e.mode !== 'append' && e.after === undefined
        && !readOnly(path) && !e.conn && !r.isError && r.deny === undefined && matches.every(item => item.epoch === epoch)) {
        const sha = canCheck ? await sha256(e.content) : null
        if (epoch === sessionEpoch && fileSeq.get(key) === current && (lastRead.get(readerKey(key, e.agentId)) ?? 0) < current) known.set(key, new Map([[e.agentId, { sha }]]))
      }
      return r
    } finally {
      activeWrites.delete(key)
      // 即使写入失败，也不能再依据写入期间读到的版本覆盖文件。
      fileSeq.set(key, ++seq)
    }
  }).catch(($, e, next) => ({ deny: `远端写入出错，请用 Read 确认文件内容。${next.error.message}` }))

  // 先让内置 Bash 检查权限和拒绝规则，实际执行时再请求 exec 的授权。
  on('tool.call', { tool: 'Bash' }, ($, e, next) => {
    const route = parseBashRemote(e.command)
    if (route.kind === 'local') return next(e)
    if (route.kind === 'deny') return { deny: route.reason }
    if (e.run_in_background) return { deny: '远端 Bash 不支持后台运行，请用 exec 或 Monitor。' }
    if (e.dangerouslyDisableSandbox) return { deny: '远端 Bash 不支持禁用沙箱，请用 exec。' }
    if (e.timeout !== undefined && (!Number.isFinite(e.timeout) || e.timeout <= 0 || e.timeout > 600000)) {
      return { deny: '远端 Bash 的 timeout 须大于 0 且不超过 600000 毫秒，长命令请用 exec。' }
    }
    return next(e)
  }).catch(($, e, next) => parseBashRemote(e.command).kind === 'local' ? next(e) : { deny: `远端 Bash 检查失败。${next.error.message}` })

  on('tool.run', { tool: 'Bash' }, async ($, e, next) => {
    const route = parseBashRemote(e.command)
    if (route.kind === 'local') return next(e)
    if (route.kind === 'deny') return { deny: route.reason }
    const { host, cmd, sudo } = route
    const timeout = e.timeout ? Math.ceil(e.timeout / 1000) : undefined
    return bashResult(await $.agent.call({
      tool: 'mcp__remote-ssh__exec', agentId: e.agentId,
      input: { host, cmd, ...(sudo ? { sudo: true } : {}), ...(timeout ? { timeout } : {}), max_chars: 20000 },
    }, { signal: next.signal }))
  }).catch(($, e, next) => parseBashRemote(e.command).kind === 'local' ? next(e) : { deny: `远端 Bash 执行失败。${next.error.message}` })

  on('tool.check', { tool: 'Monitor' }, async ($, e, next) => {
    const actualCmd = commandOf(e.input)
    const entry = e.tool_use_id ? pendingMonitors.get(e.tool_use_id) : undefined
    if (entry && actualCmd !== entry.command) {
      return { decision: 'deny', reason: '远端 Monitor 接收命令被意外改写，已拒绝执行。' }
    }
    const reason = e.tool_use_id ? entry?.askReason : pendingAskByCmd.get(actualCmd)
    const r = await next(e)
    return !reason || r.decision === 'deny' ? r : { decision: 'ask', reason }
  }).catch(($, e, next) => (e.tool_use_id ? pendingMonitors.has(e.tool_use_id) : pendingAskByCmd.has(commandOf(e.input)))
    ? { decision: 'deny', reason: '远端 Monitor 权限检查失败。' } : next(e))

  on('tool.call', { tool: 'Monitor' }, async ($, e, next) => {
    if (e.ws || !e.command) return next(e)
    const route = parseMonitorRemote(e.command)
    if (route.kind === 'local') return next(e)
    if (route.kind === 'deny') return { deny: route.reason }
    if (e.timeout_ms !== undefined && (!Number.isFinite(e.timeout_ms) || e.timeout_ms <= 0)) {
      return { deny: '远端 Monitor 的 timeout_ms 须为正数。' }
    }
    // next 只会看到接收脚本，打开远端通道之前还要检查原命令。
    const verdict = await $.tool.check({
      tool: 'Monitor', input: { command: e.command, description: e.description, timeout_ms: e.timeout_ms },
    })
    if (verdict.decision === 'deny') return { deny: verdict.reason ?? 'Monitor 调用已被权限规则拒绝。' }
    if (!(await $.tool.list()).some(t => t.name === MONITOR_OPEN)) {
      return { deny: '当前 remote-ssh-mcp 版本不支持远端 Monitor，请先升级 remote-ssh-mcp。' }
    }
    const { host, cmd, sudo } = route
    const timeout = Math.min(1800, Math.max(1, Math.ceil((e.timeout_ms ?? 300000) / 1000)))
    const r = await $.agent.call({
      tool: MONITOR_OPEN, input: { host, cmd, ...(sudo ? { sudo: true } : {}), timeout }, agentId: e.agentId,
    }, { signal: next.signal })
    if (r.deny !== undefined || r.isError) return { deny: r.deny ?? r.text ?? '无法启动远端 Monitor。' }
    const { command, socket, tokenFile } = receiverCommand($.plugin.root, r.text ?? '')
    const askReason = verdict.decision === 'ask'
      ? verdict.reason ? `${verdict.reason}（原命令：${e.command}）` : `远端 Monitor 需要确认：${e.command}`
      : undefined
    if (e.tool_use_id) pendingMonitors.set(e.tool_use_id, { command, askReason })
    if (askReason) pendingAskByCmd.set(command, askReason)
    try {
      const res = await next({ ...e, command })
      if (res.deny !== undefined || res.isError) await cancelChannel($, socket, tokenFile)
      return res
    } catch (err) {
      await cancelChannel($, socket, tokenFile)
      throw err
    } finally {
      if (e.tool_use_id) pendingMonitors.delete(e.tool_use_id)
      if (askReason) pendingAskByCmd.delete(command)
    }
  }).catch(($, e, next) => e.ws || !e.command || parseMonitorRemote(e.command).kind === 'local'
    ? next(e) : { deny: `无法启动远端 Monitor。${next.error.message}` })

  // 待确认的覆写须保留到授权返回，才能识别并拒绝跨会话的旧请求。
  on('session.end', ($, e, next) => { sessionEpoch++; known.clear(); fileSeq.clear(); lastRead.clear(); return next(e) })
    .catch(($, e, next) => next(e))

  on('prompt.context', async ($, e, next) => {
    const r = await next(e)
    if (!(await $.mcp.connect('remote-ssh')).isConnected) return r
    const tools = new Set((await $.tool.list()).map(t => t.name)), has = (tool: string) => tools.has(`mcp__remote-ssh__${tool}`)
    if (!has('exec') && !has('file_write')) return r
    return { ...r, blocks: [...r.blocks, { name: 'remoteHosts', text: [
      '~/.ssh/config 里的主机由 remote-ssh 连接，不要在本机 Bash 里直接跑 ssh、scp、rsync。',
      has('file_write') && '- 读写文件用 Read、Edit、Write，路径写 /ssh/<别名>/<绝对路径>，要 root 权限写 /ssh-sudo/<别名>/<绝对路径>；覆盖和修改前会自动备份到 ~/ops-backups/ 并保留权限，含 <redacted> 打码的文件可直接用 Edit 局部修改。Read 支持文本、图片、PDF 和 .ipynb。图片和 PDF 只能用登录用户读取，PDF 和 .ipynb 只读。' + (showFileWrite ? '只有要带 after 或追加时才直接调 file_write。' : ''),
      has('monitor_open') && (has('exec')
        ? '- 等日志出现某一行、几分钟内能等到的，用一条 exec 把触发、等待、取结果做完，timeout 设够，不用 Monitor。要长时间盯着、每条新日志都要马上处理时才用 Monitor'
        : '- 实时盯远端日志或条件轮询用 Monitor') + "，必须以 tail -F /ssh/<别名>/<路径> 或 cd /ssh/<别名>/<目录> && <单条命令或简单 while/until 轮询> 开头，要过滤就直接在后面接管道，如 2>&1 | grep -E 'ERROR|^tail:'；/ssh/ 和 /ssh-sudo/ 是虚拟路径而非本机挂载目录，写进多行脚本或循环体不会走远端。",
      has('pipe') && '- 传本机文件到主机，或在主机之间搬数据：pipe。',
      has('reboot') && '- 重启主机，包括进 BIOS：reboot。',
      has('firewall') && '- 看、改防火墙：firewall。',
      has('ssh_port') && '- 换 SSH 端口：ssh_port。',
      has('xui_api') && '- 调 x-ui、3x-ui 面板接口：xui_api。',
      has('exec') && '- 远端命令和搜索优先用 exec，直接调用，不用先搜索工具。复杂脚本、并发 cmds、多主机、长超时、conn、pswd、PowerShell、redact:false 一律用 exec。简单单机前台命令也能在 Bash 写 cd /ssh/<别名>/<目录> && <命令>，工作目录仅对本次有效。',
      '没读全的已有文件不能用 Write 整份覆盖。',
    ].filter(Boolean).join('\n') }] }
  }).catch(($, e, next) => next(e))
}
