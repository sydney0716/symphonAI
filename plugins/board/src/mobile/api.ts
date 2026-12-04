import { randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { realpathSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute } from 'node:path'
import { isIP } from 'node:net'
import type { Duplex } from 'node:stream'

import type { Computer, Device, EventFrame, Info, MobileChange } from './protocol.js'
export type { Computer, MobileChange } from './protocol.js'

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
export type PushEvent = {
  key: string; title: string; state: 'Question' | 'Problem' | 'Done'; question?: string
  computer: Computer; session: string; reveal?: string
}
export type PushPresence = { active: boolean; view?: { computer: Computer; session: string } }
export type MacPushSnapshot = { presence: PushPresence; events: PushEvent[] }
export type HomePush = {
  keySet(): Promise<boolean>
  publishEvents(events: PushEvent[], devices: string[], mac?: MacPushSnapshot): Promise<void>
  request(device: string, method: string, path: string, body?: Record<string, unknown>,
    enrolled?: () => Promise<boolean>): Promise<{ status: number; body: unknown }>
}
export type MobileConfig = {
  computer: Computer
  port: number
  secret: string
  version: string
  device?(fingerprint: string): Promise<string | undefined>
  mac?(): Relay | undefined
  enrolled?(): Promise<boolean>
  registryFile?: string
  push?(): HomePush | undefined
  pushEvents?(signal: AbortSignal): Promise<PushEvent[]>
}

type Relay = { port: number; secret: string }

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

interface RelayPeer {
  terminate(): void
  on(event: 'close' | 'error', callback: () => void): void
  on(event: 'message', callback: (bytes: Buffer) => void): void
}

function websockets() {
  const anchor = process.argv[1]
  const require = createRequire(import.meta.url)
  // The actual CLI owns the pinned gateway in an installed application.
  const cli = anchor && isAbsolute(anchor) ? createRequire(realpathSync(anchor)) : require
  const web = createRequire(cli.resolve('@deepseek-ai/dsh-web-app/package.json'))
  const session = createRequire(web.resolve('@deepseek-ai/dsh-api-session-controller/package.json'))
  const gateway = createRequire(session.resolve('@deepseek-ai/dsh-api-gateway/package.json'))
  return gateway('ws') as {
    WebSocketServer: new (config: object) => {
      handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer, accept: (peer: Peer) => void): void
      close(): void
    }
    WebSocket: new (url: string, config: object) => RelayPeer
  }
}

const bodyLimit = 64 * 1024
const historyLimit = 256
const validId = /^[A-Za-z0-9_-]{1,200}$/
const matches = (supplied: unknown, expected: string) => typeof supplied === 'string' &&
  Buffer.byteLength(supplied) === Buffer.byteLength(expected) && timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))
const number = (value: string | null) => value !== null && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : undefined

type CachedConversation = { id: string; title: string; updatedAt: number; waiting: boolean }
type CachedWorkspace = { id: string; title: string; conversations: CachedConversation[] }
function registryRows(value: unknown): CachedWorkspace[] {
  const root = value as { workspaces?: CachedWorkspace[] } | undefined
  if (!Array.isArray(root?.workspaces)) throw new Error('Invalid session registry.')
  return root.workspaces.map(workspace => {
    if (!workspace || typeof workspace.id !== 'string' || !validId.test(workspace.id) ||
        typeof workspace.title !== 'string' || !Array.isArray(workspace.conversations)) throw new Error('Invalid workspace.')
    const conversations = workspace.conversations.map(row => {
      if (!row || typeof row.id !== 'string' || !validId.test(row.id) || typeof row.title !== 'string' ||
          !Number.isFinite(row.updatedAt) || typeof row.waiting !== 'boolean') throw new Error('Invalid session.')
      return { id: row.id, title: row.title, updatedAt: row.updatedAt, waiting: row.waiting }
    })
    return { id: workspace.id, title: workspace.title, conversations }
  })
}

function json(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
  response.end(JSON.stringify(value))
}

async function readBody(request: IncomingMessage, limit = bodyLimit): Promise<Record<string, unknown>> {
  if (Number(request.headers['content-length']) > limit) { request.resume(); throw new MobileError(413, 'Request is too large.') }
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    if (!request.headers['content-length'] && !request.headers['transfer-encoding']) return {}
    throw new MobileError(415, 'Use application/json.')
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const raw of request.iterator({ destroyOnReturn: false })) {
    const chunk = Buffer.from(raw)
    size += chunk.length
    if (size > limit) { request.resume(); throw new MobileError(413, 'Request is too large.') }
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
  const { WebSocketServer, WebSocket } = websockets()
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false })
  const registrations = new Map<ServerResponse, Relay>()
  const phonePeers = new Set<Peer>()
  let relayPeer: RelayPeer | undefined
  let relayActive: Relay | undefined
  let relaySequence: number | undefined
  let refreshing = false
  const currentRelay = () => [...registrations.values()].at(-1) ?? config.mac?.()
  let macPresence: PushPresence = { active: false }
  let sequence = Date.now() * 1000
  const history: EventFrame[] = []
  const peers = new Map<Peer, string | undefined>()
  const sends = new Map<string, number[]>()
  const known = new Map<string, number>()
  let macOnline = false
  const cacheFile = config.computer === 'ubuntu' ? config.registryFile : undefined
  let registry: CachedWorkspace[] = []
  const cached = cacheFile ? readFile(cacheFile, 'utf8').then(value => { registry = registryRows(JSON.parse(value)) }).catch(() => {}) : Promise.resolve()
  let refreshingRegistry = false
  let registryDirty = true
  let cachedRelay: Relay | undefined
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
    const relay = currentRelay()
    if (!relay || !Number.isInteger(relay.port) || relay.port < 1 || relay.port > 65535) throw new MobileError(503, 'This Mac is offline')
    try {
      const timeout = AbortSignal.timeout(url.pathname === '/v1/computers/mac/registry' ? 15_000 : 4000)
      return await fetch(`http://127.0.0.1:${relay.port}${url.pathname}${url.search}`, {
        method, redirect: 'error', headers: { 'X-SymphonAI-Proxy': relay.secret, 'Content-Type': 'application/json' },
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    } catch { throw new MobileError(503, 'This Mac is offline') }
  }
  function syncRegistry() {
    const relay = currentRelay()
    if (!cacheFile || !relay || refreshingRegistry || (!registryDirty && relay === cachedRelay)) return
    refreshingRegistry = true
    registryDirty = false
    void (async () => {
      await cached
      const response = await forward(new URL('http://localhost/v1/computers/mac/registry'))
      if (!response.ok) throw new Error()
      const next = registryRows(await response.json())
      if (relay !== currentRelay()) return
      if (JSON.stringify(next) !== JSON.stringify(registry)) {
        await mkdir(dirname(cacheFile), { recursive: true, mode: 0o700 })
        const staging = cacheFile + '.' + randomUUID()
        try {
          await writeFile(staging, JSON.stringify({ workspaces: next }), { mode: 0o600, flag: 'wx' })
          await rename(staging, cacheFile)
        } finally { await rm(staging, { force: true }) }
        registry = next
      }
      cachedRelay = relay
    })().catch(() => { registryDirty = true }).finally(() => { refreshingRegistry = false })
  }
  function syncRelay() {
    if (config.computer !== 'ubuntu' || refreshing) return
    syncRegistry()
    refreshing = true
    void (async () => {
      const relay = currentRelay()
      if (relayActive !== relay) {
        relayPeer?.terminate()
        relayPeer = undefined
        relayActive = relay
        relaySequence = undefined
        emit({ type: 'computer.changed', computer: 'mac' })
      }
      if (!relay || !await config.enrolled?.() || relay !== currentRelay()) {
        relayPeer?.terminate()
        relayPeer = undefined
        return
      }
      if (relayPeer) return
      const url = new URL(`ws://127.0.0.1:${relay.port}/v1/events`)
      if (relaySequence !== undefined) url.searchParams.set('after', String(relaySequence))
      const link = new WebSocket(url.href, { headers: { 'X-SymphonAI-Proxy': relay.secret, 'X-SymphonAI-Phone': 'enrolled' },
        handshakeTimeout: 3000, maxPayload: 2048, followRedirects: false })
      relayPeer = link
      link.on('error', () => link.terminate())
      link.on('close', () => {
        if (relayPeer !== link) return
        relayPeer = undefined
        emit({ type: 'computer.changed', computer: 'mac' })
      })
      link.on('message', bytes => {
        if (relayPeer !== link || relay !== currentRelay()) return
        try {
          const { seq, event } = JSON.parse(bytes.toString()) as { seq: number; event: MobileChange | { type: 'resync' } }
          if (!Number.isSafeInteger(seq)) return
          if (event.type === 'resync') emit({ type: 'computer.changed', computer: 'mac' })
          else if (['conversation.changed', 'list.changed', 'decision.changed', 'agents.changed'].includes(event.type)) {
            emit({ type: event.type, computer: 'mac', session: typeof event.session === 'string' ? event.session : undefined })
          }
          if (['resync', 'conversation.changed', 'list.changed', 'decision.changed'].includes(event.type)) {
            registryDirty = true
            syncRegistry()
          }
          relaySequence = seq
        } catch { /* Discard malformed relay frames. */ }
      })
    })().catch(() => {}).finally(() => { refreshing = false })
  }
  const poll = setInterval(() => {
    void (async () => {
      for (const [peer, fingerprint] of peers) {
        if (fingerprint && !await config.device?.(fingerprint).catch(() => undefined)) peer.close(1008)
      }
      const now = Date.now()
      for (const [name, time] of known) if (time < now - 60_000) { sends.delete(name); known.delete(name) }
      syncRelay()
    })().catch(() => {})
  }, 2000)
  poll.unref()

  const pairAttempts = new Map<string, { count: number; until: number }>()
  const pairingHandler = Symbol.for('symphonai.mobile.pair')
  type Pair = (body: Record<string, unknown>) => Promise<{ certificate: string; chain: string[]; address: string } | undefined>
  const pairingAllowed = (request: IncomingMessage) => {
    const source = request.headers['x-symphonai-pair-source']
    if (!matches(request.headers['x-symphonai-proxy'], config.secret) || typeof source !== 'string' || !isIP(source)) return false
    const now = Date.now()
    const prior = pairAttempts.get(source)
    if (prior && prior.until > now) return ++prior.count <= 10
    for (const [ip, attempt] of pairAttempts) if (attempt.until <= now) pairAttempts.delete(ip)
    if (pairAttempts.size >= 4096) return false
    pairAttempts.set(source, { count: 1, until: now + 60_000 })
    return true
  }
  const computers = (): Device[] => config.computer === 'mac'
    ? [{ id: 'mac', title: 'This Mac', state: 'connected' }]
    : [{ id: 'ubuntu', title: 'Ubuntu', state: 'connected' }, { id: 'mac', title: 'This Mac', state: macOnline ? 'connected' : 'offline' }]
  const checkMac = async () => {
    macOnline = await forward(new URL('http://localhost/v1/info')).then(async result => {
      await result.body?.cancel()
      return result.ok
    }, () => false)
  }

  const server = createServer({ requestTimeout: 20_000, headersTimeout: 10_000 }, (request, response) => {
    const abort = new AbortController()
    response.once('close', () => abort.abort())
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://localhost')
      if (request.method === 'POST' && url.pathname === '/relay' && config.computer === 'ubuntu' &&
          matches(request.headers['x-symphonai-relay-control'], config.secret)) {
        const { port, secret } = await readBody(request)
        if (typeof port !== 'number' || !Number.isInteger(port) || port < 1024 || port > 65535 ||
            typeof secret !== 'string' || !/^[a-f0-9]{64}$/.test(secret)) throw new MobileError(400, 'Invalid Mac relay.')
        if (response.destroyed) return
        registrations.set(response, { port, secret })
        response.writeHead(200, { 'Cache-Control': 'no-store' }).flushHeaders()
        const heartbeat = setInterval(() => { response.write('\n') }, 3000)
        heartbeat.unref()
        response.once('close', () => { clearInterval(heartbeat); registrations.delete(response); syncRelay() })
        syncRelay()
        return
      }
      if (config.computer === 'ubuntu' && request.method === 'POST' && url.pathname === '/v1/pair') {
        const pair = (globalThis as Record<symbol, Pair | undefined>)[pairingHandler]
        if (pair && pairingAllowed(request)) {
          const body = await readBody(request, 8192).catch(() => ({}))
          const result = await pair(body).catch(() => undefined)
          if (result) {
            await checkMac()
            return json(response, 200, { ...result, computers: computers() })
          }
        }
        return json(response, 403, { error: 'Pairing refused.' })
      }
      const name = await device(request)
      if (!name) return json(response, 401, { error: 'Unauthorized.' })
      if (config.computer === 'mac' && url.pathname === '/v1/push/presence' && request.method === 'POST') {
        const body = await readBody(request, 8192)
        if (typeof body.active !== 'boolean') throw new MobileError(400, 'Invalid presence.')
        const view = body.view as PushPresence['view']
        if (view !== undefined && (!view || !['ubuntu', 'mac'].includes(view.computer) ||
          typeof view.session !== 'string' || !validId.test(view.session))) throw new MobileError(400, 'Invalid presence.')
        macPresence = { active: body.active, view: body.active ? view : undefined }
        return json(response, 200, {})
      }
      if (config.computer === 'mac' && url.pathname === '/v1/push/snapshot' && request.method === 'GET' && config.pushEvents) {
        const events = await config.pushEvents(abort.signal)
        return json(response, 200, { presence: macPresence, events } satisfies MacPushSnapshot)
      }
      if (url.pathname.startsWith('/v1/push/') && config.computer === 'ubuntu') {
        const push = config.push?.()
        const fingerprint = String(request.headers['x-symphonai-device']).toLowerCase()
        if (!push) return json(response, 404, { error: 'Route not found.' })
        const result = await push.request(fingerprint, request.method ?? '', url.pathname.slice('/v1/push/'.length),
          request.method === 'POST' ? await readBody(request, 8192) : undefined, async () => Boolean(await device(request)))
        return json(response, result.status, result.body)
      }
      if (request.method === 'GET' && url.pathname === '/v1/info') {
        if (config.computer === 'ubuntu') await checkMac()
        return json(response, 200, { apiVersion: 1, serverVersion: config.version, computers: computers() } satisfies Info)
      }
      const route = /^\/v1\/computers\/(mac|ubuntu)\/(.+)$/.exec(url.pathname)
      if (!route) throw new MobileError(404, 'Route not found.')
      const path = route[2].split('/').map(segment => decodeURIComponent(segment))
      if (path.some(segment => !validId.test(segment))) throw new MobileError(404, 'Route not found.')
      const method = request.method
      if (method !== 'GET' && method !== 'POST') throw new MobileError(405, 'Method not allowed.')
      const body = method === 'POST' ? await readBody(request) : undefined
      if (config.computer === 'ubuntu' && method === 'POST' && path[0] === 'conversations' && (path.length === 1 || path[2] === 'messages')) {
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
      try {
        const result = await forward(url, method, body, abort.signal)
        if (result.status === 503 && !currentRelay()) throw new MobileError(503, 'This Mac is offline')
        return json(response, result.status, await result.json())
      } catch (error) {
        if (!(error instanceof MobileError) || error.status !== 503 || method !== 'GET') throw error
        await cached
        if (path[0] === 'workspaces' && path.length === 1) {
          return json(response, 200, { workspaces: registry.map(({ id, title }) => ({ id, title, available: false })) })
        }
        if (path[0] === 'workspaces' && path[2] === 'conversations' && path.length === 3) {
          const workspace = registry.find(row => row.id === path[1])
          return json(response, 200, { conversations: (workspace?.conversations ?? []).map(row => ({
            ...row, running: false, available: false,
          })) })
        }
        if (path[0] === 'decisions' && path.length === 1) return json(response, 200, { decisions: [] })
        throw error
      }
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
        if (config.computer === 'mac' && request.headers['x-symphonai-phone'] === 'enrolled') phonePeers.add(peer)
        peer.on('close', () => { peers.delete(peer); phonePeers.delete(peer) })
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
  return { ready, phoneAvailable: () => phonePeers.size > 0, async macPushSnapshot(signal: AbortSignal) {
    const relay = currentRelay()
    if (!relay) return undefined
    return forward(new URL('http://localhost/v1/push/snapshot'), 'GET', undefined, signal).then(async result => {
      if (!result.ok) return undefined
      const snapshot = await result.json() as MacPushSnapshot
      if (relay === currentRelay()) return snapshot
    }).catch(() => undefined)
  }, close() {
    unsubscribe()
    clearInterval(poll)
    for (const peer of peers.keys()) peer.terminate()
    relayPeer?.terminate()
    wss.close()
    server.close()
    server.closeAllConnections()
  } }
}
