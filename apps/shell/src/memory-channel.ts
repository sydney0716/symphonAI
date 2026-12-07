import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'

type Home = {
  id: string
  online: boolean
  request(input: unknown): Promise<Response>
}
type Snapshot = { person: unknown[]; project: unknown[] }
type Cache = { person: unknown[]; projects: Record<string, unknown[]> }
const projectId = /^[a-f0-9]{32}$/u
const offline = "Home is offline; memory can't be saved now."
const requestLimit = 8192
const dreamRequestLimit = 2 * 1024 * 1024
const responseLimit = 6 * 1024 * 1024
const empty = (): Cache => ({ person: [], projects: {} })

function send(response: ServerResponse, status: number, data: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(data))
}

async function input(request: IncomingMessage) {
  if (Number(request.headers['content-length']) > dreamRequestLimit) {
    request.resume()
    throw new Error('Large request')
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.from(chunk)
    size += bytes.length
    if (size > dreamRequestLimit) { request.resume(); throw new Error('Large request') }
    chunks.push(bytes)
  }
  const value = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { project?: unknown; change?: { action?: unknown } }
  if (size > requestLimit && value?.change?.action !== 'dream-apply') throw new Error('Large request')
  if (typeof value?.project !== 'string' || !projectId.test(value.project)) throw new Error('Invalid project')
  return { project: value.project, change: value.change }
}

export async function memoryChannel(file: string, home: () => Home) {
  const proof = randomBytes(32).toString('hex')
  const auth = Buffer.from('Bearer ' + proof)
  const loaded = await readFile(file, 'utf8').then(value => JSON.parse(value) as Record<string, Cache>).catch(() => ({}))
  const cache = new Map(Object.entries(loaded))
  let tail = Promise.resolve()
  let polling = false
  function serial<T>(run: () => Promise<T>) {
    const job = tail.then(run)
    tail = job.then(() => {}, () => {})
    return job
  }

  async function refresh(source: Home, project?: string, change?: unknown) {
    const reply = await source.request({ project, change }).catch(() => undefined)
    if (!reply || source.id !== home().id) return undefined
    const raw = await reply.text()
    if (Buffer.byteLength(raw) > responseLimit) throw new Error('Large memory snapshot')
    const data = JSON.parse(raw)
    if (!reply.ok) return { status: reply.status, data }
    const snapshot = data as Snapshot
    if (!Array.isArray(snapshot?.person) || !Array.isArray(snapshot.project)) throw new Error('Invalid memory snapshot')
    const previous = cache.get(source.id) ?? empty()
    const next = { person: snapshot.person, projects: project ? { ...previous.projects, [project]: snapshot.project } : previous.projects }
    if (JSON.stringify(previous) !== JSON.stringify(next) || !cache.has(source.id)) {
      cache.set(source.id, next)
      const staged = file + '.pending'
      try {
        await writeFile(staged, JSON.stringify(Object.fromEntries(cache)), { mode: 0o600, flag: 'wx' })
        await rename(staged, file)
      } catch { /* The in-memory copy is still available for this desktop run. */ }
      finally { await rm(staged, { force: true }).catch(() => {}) }
    }
    return { status: 200, data: snapshot }
  }

  const server = createServer((request, response) => {
    const header = Buffer.from(request.headers.authorization ?? '')
    if (header.length !== auth.length || !timingSafeEqual(header, auth)) return send(response, 403, { message: 'Access refused.' })
    if (request.method !== 'POST' || request.url !== '/memory') return send(response, 405, { message: 'Use POST.' })
    void input(request).then(({ project, change }) => serial(async () => {
      const source = home()
      if (source.id === 'local') return send(response, 200, { local: true })
      const result = source.online ? await refresh(source, project, change) : undefined
      if (result) return send(response, result.status, result.data)
      if (change !== undefined) return send(response, 503, { message: offline })
      if (source.id !== home().id) return send(response, 503, { message: 'Home changed. Try again.' })
      const previous = cache.get(source.id) ?? empty()
      return send(response, 200, { person: previous.person, project: previous.projects[project] ?? [], offline: true })
    })).catch(() => send(response, 400, { message: 'Memory could not be loaded.' }))
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Could not open the Home memory channel.')
  const timer = setInterval(() => {
    if (polling) return
    const source = home()
    if (!source.online || source.id === 'local') return
    polling = true
    // Refresh one subscribed project at a time so a large cache never delays a
    // conversation's request behind a single long batch.
    void (async () => {
      const projects = Object.keys(cache.get(source.id)?.projects ?? {})
      for (const project of projects.length ? projects : [undefined]) {
        if (source.id !== home().id || !home().online) break
        await serial(() => refresh(source, project))
      }
    })().catch(() => {}).finally(() => { polling = false })
  }, 2000)
  return { environment: JSON.stringify({ port: address.port, proof }), close: () => { clearInterval(timer); server.close() } }
}
