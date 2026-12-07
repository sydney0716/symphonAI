import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { join } from 'node:path'

export async function withMcp(repo, env, use) {
  const child = spawn(process.execPath, ['src/index.js'], { cwd: join(repo, 'mcp'), env, stdio: ['pipe', 'pipe', 'pipe'] })
  child.stdin.on('error', () => {})
  child.stderr.resume()
  const pending = new Map()
  let next = 0
  function disconnect(error) {
    for (const handler of pending.values()) handler.reject(error)
    pending.clear()
  }
  child.once('error', disconnect)
  const closed = new Promise(resolve => child.once('close', () => {
    disconnect(new Error('The MCP process closed before responding.'))
    resolve()
  }))
  createInterface({ input: child.stdout }).on('line', line => {
    let message
    try { message = JSON.parse(line) }
    catch { return disconnect(new Error('Invalid MCP stdio message.')) }
    const handler = pending.get(message.id)
    if (!handler) return
    pending.delete(message.id)
    if (message.error) handler.reject(new Error('MCP ' + message.error.message))
    else handler.resolve(message.result)
  })
  function send(message) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
  }
  async function request(method, params) {
    const id = ++next
    let timer
    try {
      return await new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject })
        timer = setTimeout(() => reject(new Error('MCP did not answer ' + method + '.')), 8000)
        send({ id, method, params })
      })
    } finally {
      pending.delete(id)
      clearTimeout(timer)
    }
  }
  try {
    await request('initialize', {
      protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'opengym-evaluation', version: '1' },
    })
    send({ method: 'notifications/initialized' })
    return await use(request)
  } finally {
    child.kill('SIGKILL')
    await closed
  }
}
