import type { ToolCallResult } from 'claude-code'

export const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

type Route = { kind: 'local' } | { kind: 'deny', reason: string }
  | { kind: 'remote', host: string, sudo: boolean, cmd: string }

const local = { kind: 'local' } as const
const invalid = { kind: 'deny', reason: '远端命令只支持单台主机、单个静态路径和单行简单命令，复杂命令请用 exec。' } as const
const follow = { kind: 'deny', reason: '远端 tail 持续跟踪请改用 Monitor。' } as const
const unsupported = { kind: 'deny', reason: '/ssh/ 和 /ssh-sudo/ 是虚拟路径，不是本机挂载目录。远端 Monitor 只能以 tail -F /ssh/<别名>/<路径> 或 cd /ssh/<别名>/<目录> && <命令或简单 while/until 轮询> 开头，复杂脚本请改用 exec。' } as const
const virtualPrefix = /(?:^|[\s'"=:])\/ssh(?:-sudo)?\//
const countArg = /^[+-]?\d+[kKMGT]?$/
const followLong = /^--(?:f|fo|fol|foll|follo|follow)(?:=.*)?$/
const tailStart = /^(?:env[ \t]+(?:[A-Za-z_]\w*=[\w.,:+%@/-]*[ \t]+)+)?(?:\/(?:[\w.-]+\/)*)?(tail)[ \t]+/

// 统一解析 GNU tail 的静态与跟踪选项：支持组合短选项（-fn 2、-Fn0、-Fc 50）、旧式语法（-10cf、-cf）和长选项缩写。
function inspectTail(args: string[], withFiles: boolean) {
  let valid = true, tracking = false
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!
    if (flag === '--') {
      if (!withFiles && i !== args.length - 1) valid = false
      break
    }
    if (withFiles && !flag.startsWith('-')) continue
    if (!flag.startsWith('-') || flag === '-') { valid = false; continue }
    if (flag.startsWith('--')) {
      if (flag === '--lines' || flag === '--bytes') {
        if (countArg.test(args[i + 1] ?? '')) i++
        else valid = false
      } else if (followLong.test(flag)) {
        tracking = true
        if (!/^[^=]+(?:=name|=descriptor)?$/.test(flag)) valid = false
      } else if (!/^--(quiet|silent|verbose|zero|retry|(lines|bytes)=[+-]?\d+[kKMGT]?)$/.test(flag)) {
        valid = false
      }
      continue
    }
    if (/^-(?:\d+[bcl]?|[bcl])[fF]$/.test(flag)) { tracking = true; continue }
    if (/^-\d+[bcl]?$/.test(flag)) continue
    for (let j = 1; j < flag.length; j++) {
      const ch = flag[j]!
      if (ch === 'q' || ch === 'v' || ch === 'z') continue
      if (ch === 'f' || ch === 'F') { tracking = true; continue }
      if (ch === 'n' || ch === 'c') {
        const rest = flag.slice(j + 1)
        if (rest) {
          if (!countArg.test(rest)) valid = false
        } else if (countArg.test(args[i + 1] ?? '')) {
          i++
        } else {
          valid = false
        }
        break
      }
      valid = false
      break
    }
  }
  return { valid, tracking }
}

// 只拆完整包裹路径的引号，不解释变量、转义或通配符。
function location(word: string) {
  const quoted = /^(?:"[^"]*"|'[^']*')$/.test(word)
  if (!quoted && /[\s'"*?\[\]{}()]/.test(word)) return
  const m = /^\/ssh(-sudo)?\/([A-Za-z0-9][A-Za-z0-9_.-]*)(\/.*)$/.exec(quoted ? word.slice(1, -1) : word)
  if (!m || /[$;&\\]/.test(word) || m[3]!.split('/').includes('..')) return
  return { host: m[2]!, sudo: !!m[1], path: quote(m[3]!) }
}

function simple(cmd: string) {
  return !cmd.startsWith('#') && !/[;&]/.test(cmd) && !virtualPrefix.test(cmd)
    && /^(?:[^'"\\()]|\\.|'[^']*'|"(?:[^"\\]|\\.)*")+$/.test(cmd)
}

// 仅还原选项的引号和转义，不对参数做 shell 展开。
function words(cmd: string) {
  const result: string[] = []
  let word = '', quoted = ''
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!
    if (c === '\\' && quoted !== "'" && (!quoted || /["$`\\]/.test(cmd[i + 1]!))) word += cmd[++i]
    else if (quoted) {
      if (c === quoted) quoted = ''
      else word += c
    } else if (c === "'" || c === '"') quoted = c
    else if (c === ' ' || c === '\t') {
      if (word) result.push(word)
      word = ''
    } else word += c
  }
  if (word) result.push(word)
  return result
}

function inDirectory(args: string, monitor: boolean): Route {
  const split = args.indexOf('&&')
  if (split < 0) return { kind: 'deny', reason: '远端工作目录不跨调用保留，请写 cd /ssh/<别名>/<目录> && <命令>。' }
  const at = location(args.slice(0, split).trim()), rest = args.slice(split + 2).trim()
  if (!at) return invalid
  if (/^(while|until)\b/.test(rest)) {
    if (!monitor) return invalid
    const loop = /^(?:while|until)\s+([^;]+);\s*do\s+([^;]+);\s*sleep\s+\d+(?:\.\d+)?\s*;\s*done$/.exec(rest)
    if (!loop || !simple(loop[1]!.trim()) || !simple(loop[2]!.trim())) return invalid
  } else if (!simple(rest)) return invalid
  const start = tailStart.exec(rest)
  if (start) {
    const tail = inspectTail(words(rest.slice(start[0].length)), true)
    if (tail.tracking) {
      if (!tail.valid) return invalid
      if (!monitor) return follow
    }
  }
  return { kind: 'remote', host: at.host, sudo: at.sudo, cmd: `cd ${at.path} && ${rest}` }
}

function viewOptions(tool: string, flags: string[]) {
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i]!
    if (flag === '--') return i === flags.length - 1
    if (tool === 'ls') {
      if (!/^(-[aAbBcCdDfFgGhHiklLmnNoOpqQrRsStuvxXZ1]+|--(all|almost-all|directory|human-readable|recursive|reverse|size|classify|numeric-uid-gid|color(=auto|=never|=always)?|sort=\w+|time-style=[\w-]+))$/.test(flag)) return false
    } else if (/^(-[nc]|--lines|--bytes)$/.test(flag)) {
      if (!countArg.test(flags[++i] ?? '')) return false
    } else if (!/^(-[qvz]+|-[nc]?[+-]?\d+[kKMGT]?|--(quiet|silent|verbose|zero|(lines|bytes)=[+-]?\d+[kKMGT]?))$/.test(flag)) return false
  }
  return true
}

function beforeComment(args: string) {
  let quoted = '', wordStart = true
  for (let i = 0; i < args.length; i++) {
    const c = args[i]!
    if (c === '\\' && quoted !== "'") { i++; wordStart = false; continue }
    if (quoted) {
      if (c === quoted) quoted = ''
      continue
    }
    if (c === '#' && wordStart) return args.slice(0, i).trimEnd()
    if (c === "'" || c === '"') quoted = c
    wordStart = c === ' ' || c === '\t'
  }
  return args
}

function splitPipes(args: string) {
  const parts: string[] = []
  let quoted = '', start = 0
  for (let i = 0; i < args.length; i++) {
    const c = args[i]!
    if (c === '\\' && quoted !== "'") { i++; continue }
    if (quoted) {
      if (c === quoted) quoted = ''
      continue
    }
    if (c === "'" || c === '"') { quoted = c; continue }
    if (c === '|') {
      parts.push(args.slice(start, i))
      start = i + 1
    }
  }
  parts.push(args.slice(start))
  return parts
}

function monitorUsesVirtualPath(command: string) {
  const lines = command.split(/\r?\n/)
  if (!/^(?:(?:while|until)(?:\s|;)|[A-Za-z_][A-Za-z0-9_]*=)/.test(lines.map(beforeComment).join('\n').trimStart())) return false
  let heredocs: string[] = []
  for (const line of lines) {
    if (heredocs.length) {
      if (line.trim() === heredocs[0]) heredocs.shift()
      continue
    }
    // 打印的静态引号文本不是文件引用，重定向和命令替换仍要检查。
    const code = beforeComment(line).replace(/'[^']*'|"(?:[^"\\]|\\.)*"|((?:^|[;&|]|\b(?:do|while|until))\s*(?:echo|printf)\s+(?:[^;&|<>'"\\]|\\.|'[^']*'|"(?:[^"\\]|\\.)*")*)/g,
      (text, printed) => printed ? text.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g,
        quoted => quoted.startsWith("'") || !/[$`]/.test(quoted.replace(/\\./g, '')) ? '' : quoted) : text)
    if (/(?:^|[\s'"=:<>])\/ssh(?:-sudo)?\/[A-Za-z0-9][A-Za-z0-9_.-]*\//.test(code)) return true
    heredocs = [...code.matchAll(/'[^']*'|"(?:[^"\\]|\\.)*"|<<-?[ \t]*(?:'([^']+)'|"([^"]+)"|([^\s'"<>;&|]+))/g)]
      .flatMap(m => m[1] ?? m[2] ?? m[3] ?? [])
  }
  return false
}

function parse(command: string, monitor: boolean): Route {
  if (monitor) command = command.replace(/^(?:\s*#[^\n]*\n)+/, '')
  // 续行只用来识别虚拟路径，下面仍按原命令拒绝多行写法。
  const line = (monitor ? command.replace(/\\\r?\n/g, '') : command).trimStart()
  const start = /^(cd|ls|head)[ \t]+/.exec(line) ?? tailStart.exec(line)
  if (!start || (monitor && !['cd', 'tail'].includes(start[1]!))) {
    return monitor && monitorUsesVirtualPath(line) ? unsupported : local
  }
  const tool = start[1]!
  let args = beforeComment(line.slice(start[0].length))
  // 只认命令开头的路径参数，不扫描本机脚本、heredoc 或其他命令的内容。
  if (tool === 'cd') {
    args = args.replace(/^--[ \t]+(?=['"]?\/ssh(?:-sudo)?\/)/, '')
    if (/^-/.test(args) && virtualPrefix.test(args.split(/[;&|\r\n]/, 1)[0]!)) return invalid
    if (!/^['"]?\/ssh(?:-sudo)?\//.test(args)) return local
  }
  const path = /^(?:(?:[^\s'"|;&<>]|'[^'\r\n]*'|"[^"\r\n]*")+[ \t]+)*?(?=['"]?\/ssh(?:-sudo)?\/)/.exec(args)
  if (!path) return monitor && /<[ \t]*['"]?\/ssh(?:-sudo)?\//.test(args) ? unsupported : local
  if (monitor && !/[\r\n\0]/.test(command)) {
    const parts = splitPipes(args)
    if (parts.length > 1) {
      const left = parts.shift()!
      const redirect = /\s+(2>&1|2>\/dev\/null)\s*$/.exec(left)
      const route = parse(start[0] + left.slice(0, redirect?.index), true)
      if (route.kind !== 'remote') return invalid
      // 管道里的命令默认攒够一块才输出，mawk 连输入也攒，不改成逐行的话匹配行迟迟收不到。
      const rest = parts.map(part => part.replace(/^\s*(?=(?:[ef]?grep|sed|cut|tr|uniq|jq)(?:\s|$))/, '$&stdbuf -oL ')
        .replace(/^\s*m?awk(?=\s)/, '$& -W interactive'))
      return { ...route, cmd: `${route.cmd}${redirect ? ` ${redirect[1]}` : ''} |${rest.join('|')}` }
    }
  }
  if (/[\r\n\0]/.test(command) || /[|<>`]|\$\(/.test(args) || virtualPrefix.test(start[0])) return invalid
  if (tool === 'cd') return inDirectory(args, monitor)
  const file = args.slice(path[0].length).trimEnd()
  const trailing = monitor ? /^("[^"]*"|'[^']*'|\S+)[ \t]+(-.*)$/.exec(file) : null
  const at = location(trailing?.[1] ?? file)
  if (!at || /[;&]/.test(args)) return invalid
  const rawFlags = path[0].trim()
  if (rawFlags && !simple(rawFlags)) return invalid
  const flags = rawFlags ? words(rawFlags) : []
  if (trailing) {
    if (!simple(trailing[2]!)) return invalid
    flags.push(...words(trailing[2]!))
  }
  if (tool === 'tail') {
    const tail = inspectTail(flags, false)
    if (!tail.valid) return invalid
    if (tail.tracking && !monitor) return follow
    if (monitor && !tail.tracking) return invalid
  } else if (!viewOptions(tool, flags)) {
    return invalid
  }
  return { kind: 'remote', host: at.host, sudo: at.sudo, cmd: [start[0].trimEnd(), ...flags, at.path].join(' ') }
}

export const parseBashRemote = (command: string) => parse(command, false)
export const parseMonitorRemote = (command: string) => parse(command, true)

export function bashResult(r: ToolCallResult): ToolCallResult<'Bash'> {
  if (r.deny !== undefined) return { deny: r.deny }
  const out = r.text ?? '', [status = '', ...rest] = out.split('\n')
  if (r.isError) return { deny: out || '远端命令执行失败。' }
  if (status === 'exit=0') return { result: { stdout: rest.join('\n'), stderr: '', interrupted: false } }
  if (/^exit=\d+/.test(status)) return { deny: `远端命令已执行，退出状态 ${status}：\n${rest.join('\n')}`.trim() }
  return { deny: out || '远端命令未正常完成。' }
}

export function receiverCommand(root: string, text: string) {
  const { socket, tokenFile } = JSON.parse(text)
  if (![socket, tokenFile].every(path => typeof path === 'string' && /^\/[^\0\r\n]+$/.test(path))) {
    throw new Error('monitor_open 未返回有效的 socket 和令牌文件绝对路径。')
  }
  const command = `node ${quote(`${root}/scripts/monitor-recv.mjs`)} ${quote(socket)} ${quote(tokenFile)}`
  return { command, socket, tokenFile }
}
