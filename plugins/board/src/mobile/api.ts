import { timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import type { Duplex } from 'node:stream'

export type Computer = 'ubuntu' | 'mac'
export type MobileChange = {
  type: 'conversation.changed' | 'list.changed' | 'decision.changed' | 'agents.changed' | 'computer.changed' | 'previews.changed'
  computer?: Computer
  session?: string
}
export type MobileRequest = {
  method: 'GET' | 'POST'
  path: string[]
  query: URLSearchParams
  body?: Record<string, unknown>
  signal: AbortSignal
}
export type MobileData = {
  request(request: MobileRequest): Promise<unknown>
  subscribe(listener: (event: MobileChange) => void): () => void
}
export type MobileConfig = {
  computer: Computer
  port: number
  secret: string
  version: string
  device?(fingerprint: string): Promise<string | undefined>
  mac?(): { port: number; secret: string } | undefined
}

export class MobileError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

interface Peer {
  send(data: string): void
  close(code?: number): void
  terminate(): void
  on(event: 'close' | 'error', callback: () => void): void
  readonly bufferedAmount: number
}

function websocketServer() {
  const require = createRequire(import.meta.url)
  const session = createRequire(require.resolve('@deepseek-ai/dsh-api-session-controller/package.json'))
  const gateway = createRequire(session.resolve('@deepseek-ai/dsh-api-gateway/package.json'))
  const { WebSocketServer } = gateway('ws') as { WebSocketServer: new (config: object) => {
    handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer, accept: (peer: Peer) => void): void
    close(): void
  } }
  return new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false })
}

const bodyLimit = 64 * 1024
const historyLimit = 256
const validId = /^[A-Za-z0-9_-]{1,200}$/
const matches = (supplied: unknown, expected: string) => typeof supplied === 'string' &&
  Buffer.byteLength(supplied) === Buffer.byteLength(expected) && timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))
const number = (value: string | null) => value !== null && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : undefined

function json(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
  response.end(JSON.stringify(value))
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (Number(request.headers['content-length']) > bodyLimit) { request.resume(); throw new MobileError(413, 'Request is too large.') }
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    if (!request.headers['content-length'] && !request.headers['transfer-encoding']) return {}
    throw new MobileError(415, 'Use application/json.')
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const raw of request.iterator({ destroyOnReturn: false })) {
    const chunk = Buffer.from(raw)
    size += chunk.length
    if (size > bodyLimit) { request.resume(); throw new MobileError(413, 'Request is too large.') }
    chunks.push(chunk)
  }
  try {
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (body && typeof body === 'object' && !Array.isArray(body)) return body as Record<string, unknown>
  } catch { /* Return the same response for malformed JSON and an invalid shape. */ }
  throw new MobileError(400, 'Invalid request.')
}

export function startMobile(config: MobileConfig, data: MobileData) {
  if (!/^[a-f0-9]{64}$/.test(config.secret) || !Number.isInteger(config.port) || config.port < 0 || config.port > 65535) {
    throw new Error('Invalid mobile listener configuration.')
  }
  const wss = websocketServer()
  let sequence = Date.now() * 1000
  const history: { event: MobileChange; seq: number }[] = []
  const peers = new Map<Peer, string | undefined>()
  const sends = new Map<string, number[]>()
  const known = new Map<string, number>()
  let macOnline = false
  const device = async (request: IncomingMessage) => {
    if (!matches(request.headers['x-symphonai-proxy'], config.secret)) return undefined
    if (config.computer === 'mac') return 'relay'
    const fingerprint = request.headers['x-symphonai-device']
    if (typeof fingerprint === 'string' && /^[a-fA-F0-9]{64}$/.test(fingerprint)) return config.device?.(fingerprint.toLowerCase())
  }
  const send = (peer: Peer, value: unknown) => {
    if (peer.bufferedAmount > 512 * 1024) { peer.terminate(); return }
    try { peer.send(JSON.stringify(value)) } catch { peer.terminate() }
  }
  const emit = (change: MobileChange) => {
    const row = { event: { computer: config.computer, ...change }, seq: ++sequence }
    history.push(row)
    if (history.length > historyLimit) history.shift()
    for (const peer of peers.keys()) send(peer, row)
  }
  const unsubscribe = data.subscribe(emit)
  const forward = async (url: URL, method = 'GET', body?: Record<string, unknown>, signal?: AbortSignal) => {
    const relay = config.mac?.()
    if (!relay || !Number.isInteger(relay.port) || relay.port < 1 || relay.port > 65535) throw new MobileError(503, 'Mac is offline.')
    try {
      return await fetch(`http://127.0.0.1:${relay.port}${url.pathname}${url.search}`, {
        method, redirect: 'error', headers: { 'X-SymphonAI-Proxy': relay.secret, 'Content-Type': 'application/json' },
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(4000)]) : AbortSignal.timeout(4000),
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    } catch { throw new MobileError(503, 'Mac is offline.') }
  }
  const poll = setInterval(() => {
    void (async () => {
      for (const [peer, fingerprint] of peers) {
        if (fingerprint && !await config.device?.(fingerprint).catch(() => undefined)) peer.close(1008)
      }
      const now = Date.now()
      for (const [name, time] of known) if (time < now - 60_000) { sends.delete(name); known.delete(name) }
      if (config.computer !== 'ubuntu' || !peers.size) return
      let current = false
      try {
        const response = await forward(new URL('/v1/info', 'http://localhost'))
        current = response.ok
        await response.body?.cancel()
      } catch { /* Remote availability is reflected in the computer state. */ }
      if (current !== macOnline) { macOnline = current; emit({ type: 'computer.changed', computer: 'mac' }) }
      if (current) emit({ type: 'list.changed', computer: 'mac' })
    })().catch(() => {})
  }, 5000)
  poll.unref()

  const server = createServer({ requestTimeout: 20_000, headersTimeout: 10_000 }, (request, response) => {
    const abort = new AbortController()
    response.once('close', () => abort.abort())
    void (async () => {
      const name = await device(request)
      if (!name) return json(response, 401, { error: 'Unauthorized.' })
      const url = new URL(request.url ?? '/', 'http://localhost')
      if (request.method === 'GET' && url.pathname === '/v1/info') {
        if (config.computer === 'ubuntu') {
          macOnline = await forward(url).then(async result => { await result.body?.cancel(); return result.ok }, () => false)
        }
        return json(response, 200, { apiVersion: 1, serverVersion: config.version, computers: config.computer === 'mac'
          ? [{ id: 'mac', title: 'This Mac', state: 'connected' }]
          : [{ id: 'ubuntu', title: 'Ubuntu', state: 'connected' }, { id: 'mac', title: 'This Mac', state: macOnline ? 'connected' : 'offline' }] })
      }
      const route = /^\/v1\/computers\/(mac|ubuntu)\/(.+)$/.exec(url.pathname)
      if (!route) throw new MobileError(404, 'Route not found.')
      const path = route[2].split('/').map(segment => decodeURIComponent(segment))
      if (path.some(segment => !validId.test(segment))) throw new MobileError(404, 'Route not found.')
      const method = request.method
      if (method !== 'GET' && method !== 'POST') throw new MobileError(405, 'Method not allowed.')
      const body = method === 'POST' ? await readBody(request) : undefined
      if (method === 'POST' && path[0] === 'conversations' && (path.length === 1 || path[2] === 'messages')) {
        const now = Date.now()
        const rateKey = request.headers['x-symphonai-device']?.toString().toLowerCase() ?? name
        const recent = (sends.get(rateKey) ?? []).filter(time => time > now - 60_000)
        if (recent.length >= 30) throw new MobileError(429, 'Too many messages. Try again in a minute.')
        recent.push(now)
        sends.set(rateKey, recent)
        known.set(rateKey, now)
      }
      if (route[1] === config.computer) return json(response, 200, await data.request({ method, path, query: url.searchParams, body, signal: abort.signal }))
      if (route[1] !== 'mac' || config.computer !== 'ubuntu') throw new MobileError(404, 'Computer not found.')
      const result = await forward(url, method, body, abort.signal)
      return json(response, result.status, await result.json())
    })().catch(error => {
      if (!response.headersSent && !response.destroyed) json(response, error instanceof MobileError ? error.status : 503,
        { error: error instanceof MobileError ? error.message : 'Request unavailable.' })
    })
  })
  server.on('upgrade', (request, socket, head) => {
    socket.on('error', () => socket.destroy())
    void (async () => {
      if (!await device(request)) return socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      const url = new URL(request.url ?? '/', 'http://localhost')
      if (url.pathname !== '/v1/events') return socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
      if (peers.size >= 32) return socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
      const after = number(url.searchParams.get('after'))
      wss.handleUpgrade(request, socket, head, peer => {
        peers.set(peer, config.computer === 'ubuntu' ? request.headers['x-symphonai-device']?.toString().toLowerCase() : undefined)
        peer.on('close', () => { peers.delete(peer) })
        peer.on('error', () => peer.terminate())
        if (after === undefined || after < (history[0]?.seq ?? sequence + 1) - 1 || after > sequence) {
          send(peer, { seq: sequence, event: { type: 'resync' } })
        } else {
          for (const row of history) if (row.seq > after) send(peer, row)
        }
      })
    })().catch(() => socket.destroy())
  })
  const ready = new Promise<number>((resolve, reject) => {
    server.once('error', reject)
    server.listen(config.port, '127.0.0.1', () => {
      const address = server.address()
      if (address && typeof address !== 'string') resolve(address.port)
      else reject(new Error('Mobile listener failed.'))
    })
  })
  return { ready, close() {
    unsubscribe()
    clearInterval(poll)
    for (const peer of peers.keys()) peer.terminate()
    wss.close()
    server.close()
  } }
}
