import { readFileSync } from 'node:fs'
import { createConnection } from 'node:net'

const cancel = process.argv[2] === '--cancel'
const [socketPath, tokenFile] = process.argv.slice(cancel ? 3 : 2)
let socket
function stop(message) {
  socket?.destroy()
  if (message) process.stderr.write(message + '\n')
  process.exit(message ? 1 : 0)
}

process.on('SIGTERM', () => stop())
process.on('SIGINT', () => stop())
process.stdout.on('error', err => stop(err.code === 'EPIPE' ? undefined : '写入监控输出失败。'))

let token
try {
  token = readFileSync(tokenFile, 'utf8').replace(/[\r\n]+$/, '')
} catch (err) {
  stop(err?.code === 'ENOENT' ? '监控通道已过期或已取消，请重新发起 Monitor。' : '读取监控令牌失败。')
}
if (!token) stop('监控令牌为空。')
try {
  socket = createConnection(socketPath, () => {
    if (cancel) {
      socket.resume()
      socket.once('close', () => stop())
      socket.end(`cancel ${token}\n`)
    } else socket.write(`${token}\n`)
  })
} catch {
  stop('连接监控通道失败。')
}
socket.on('error', () => stop('监控通道连接出错。'))
if (!cancel) socket.pipe(process.stdout)
