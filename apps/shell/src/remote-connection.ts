import { spawn, type ChildProcess } from 'node:child_process'
import { appendFile, mkdir } from 'node:fs/promises'
import { createConnection, createServer } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { ensureServer, readRemoteServer, sshArguments } from './remote-install.js'

export type Computer = { id: string; label: string; remote: boolean }

export async function freeLocalPort() {
  const candidate = createServer()
  return new Promise<number>((resolve, reject) => {
    candidate.once('error', reject)
    candidate.listen(0, '127.0.0.1', () => {
      const address = candidate.address()
      candidate.close(error => error ? reject(error) : resolve(typeof address === 'object' && address ? address.port : 0))
    })
  })
}

const accepts = (port: number) => new Promise<boolean>(resolve => {
  const socket = createConnection(port, '127.0.0.1')
  const finish = (open: boolean) => { socket.destroy(); resolve(open) }
  socket.once('connect', () => finish(true)).once('error', () => finish(false)).setTimeout(250, () => finish(false))
})

export interface Forward { port: number; closed: Promise<void>; close(): void }
export async function openForward(host: string, peer: string, targetPort: number, port: number, signal: AbortSignal): Promise<Forward> {
  signal.throwIfAborted()
  const spec = `127.0.0.1:${port}:${peer}:${targetPort}`
  const child: ChildProcess = spawn('/usr/bin/ssh', sshArguments(host, [
    '-N', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=2', '-L', spec,
  ]), { stdio: ['ignore', 'ignore', 'pipe'] })
  let error = ''
  child.stderr?.on('data', chunk => { error = (error + chunk).slice(-4000) })
  let ended = false
  const closed = new Promise<void>(resolve => {
    const end = () => { ended = true; resolve() }
    child.once('error', end)
    child.once('close', end)
  })
  const close = () => { if (!ended) child.kill('SIGTERM') }
  signal.addEventListener('abort', close, { once: true })
  void closed.then(() => signal.removeEventListener('abort', close))
  try {
    const expires = Date.now() + 15_000
    while (!ended && Date.now() < expires) {
      signal.throwIfAborted()
      if (await accepts(port)) return { port, closed, close }
      await wait(150, undefined, { signal })
    }
    if (/permission denied/i.test(error)) throw new Error('SSH authentication failed.')
    if (/could not resolve|connection refused|no route|timed out/i.test(error)) throw new Error('SSH host unreachable.')
    if (/host key verification/i.test(error)) throw new Error('SSH host key verification failed.')
    throw new Error('SSH port forward could not start.')
  } catch (failure) { close(); throw failure }
}

type PreviewForward = {
  remote: URL
  forward: Forward
  guests: Set<number>
  idle?: ReturnType<typeof setTimeout>
}

export function previewPort(url: URL) {
  return ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ? Number(url.port) ||
    (url.protocol === 'https:' ? 443 : 80) : undefined
}

export class RemoteConnection {
  private readonly lifetime = new AbortController()
  private forward?: Forward
  private port?: number
  private serverPort?: number
  private cookie = ''
  private readonly previews = new Map<number, Promise<PreviewForward>>()
  private readonly activePreviews = new Map<number, PreviewForward>()
  private readonly guestPreviews = new Map<number, PreviewForward>()
  constructor(readonly computer: Computer) {}

  async log(message: string) {
    const directory = join(homedir(), 'Library', 'Logs', 'SymphonAI')
    const path = join(directory, 'remote-' + this.computer.id.replace(/[^\w@.-]/g, '_') + '.log')
    const safe = message.replace(/https?:\/\/\S+/gu, '[address masked]').replace(/[^\r\n\t\x20-\x7e]/g, '')
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await appendFile(path, new Date().toISOString() + ' ' + safe + '\n', { mode: 0o600 })
  }

  async connect(install: boolean, progress: (message: string) => void) {
    try {
      if (install) await ensureServer(this.computer.id, message => {
        if (!this.lifetime.signal.aborted) progress(message)
        void this.log(message).catch(() => {})
      })
      this.lifetime.signal.throwIfAborted()
      const info = await readRemoteServer(this.computer.id)
      this.port ??= await freeLocalPort()
      this.forward?.close()
      const forward = await openForward(this.computer.id, '127.0.0.1', info.port, this.port, this.lifetime.signal)
      this.forward = forward
      this.serverPort = info.port
      const url = new URL('http://127.0.0.1:' + this.port)
      url.searchParams.set('token', info.token)
      const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(5000)]) })
        .catch(() => { throw new Error('Server did not start.') })
      if (!response.ok && response.status !== 302 && response.status !== 303) throw new Error('Server did not start.')
      this.cookie = response.headers.getSetCookie().map(line => line.split(';')[0]).join('; ')
      void forward.closed.then(() => this.closePreviews())
      return { url, closed: forward.closed }
    } catch (reason) {
      this.forward?.close()
      const error = reason instanceof Error ? reason.message : 'Remote connection failed.'
      void this.log(error).catch(() => {})
      throw reason
    }
  }

  async previewAddress(target: URL, sessions: Iterable<string>) {
    const port = previewPort(target)
    if (!port || !this.forward || port === this.serverPort || !this.cookie) throw new Error('Preview address refused.')
    const tunnel = this.forward
    const allowed = await Promise.any([...sessions].map(async id => {
      const url = new URL('http://127.0.0.1:' + tunnel.port + '/symphonai/preview-target')
      url.searchParams.set('session', id)
      const response = await fetch(url, { headers: { Cookie: this.cookie }, signal: AbortSignal.timeout(3000) })
      if (!response.ok) throw new Error()
      const { preview, launches } = await response.json() as {
        preview?: { target?: string; source?: { kind?: string; name?: string } }
        launches?: { name: string; port: number; running: boolean }[]
      }
      if (preview?.target !== target.href) throw new Error()
      if (preview.source?.kind === 'file') return true
      if (preview.source?.kind === 'launch' && launches?.some(row => row.name === preview.source?.name && row.port === port && row.running)) return true
      throw new Error()
    })).catch(() => false)
    if (!allowed || this.forward !== tunnel) throw new Error('Preview address refused.')
    let pending = this.previews.get(port)
    if (!pending) {
      const peer = target.hostname
      pending = freeLocalPort().then(async local => {
        const forward = await openForward(this.computer.id, peer, port, local, this.lifetime.signal)
        if (this.previews.get(port) !== pending) { forward.close(); throw new Error('Preview disconnected.') }
        const preview: PreviewForward = { remote: new URL(target), forward, guests: new Set<number>() }
        this.activePreviews.set(local, preview)
        this.expirePreview(preview)
        void forward.closed.then(() => {
          this.activePreviews.delete(local)
          for (const id of preview.guests) this.guestPreviews.delete(id)
          clearTimeout(preview.idle)
          if (this.previews.get(port) === pending) this.previews.delete(port)
        })
        return preview
      })
      this.previews.set(port, pending)
      void pending.catch(() => { if (this.previews.get(port) === pending) this.previews.delete(port) })
    }
    const { forward } = await pending
    const address = new URL(target)
    address.hostname = '127.0.0.1'
    address.port = String(forward.port)
    return address.href
  }

  private expirePreview(preview: PreviewForward) {
    clearTimeout(preview.idle)
    if (!preview.guests.size) preview.idle = setTimeout(() => preview.forward.close(), 300_000)
  }

  usePreview(id: number, url?: URL) {
    const next = url?.hostname === '127.0.0.1' ? this.activePreviews.get(Number(url.port)) : undefined
    const previous = this.guestPreviews.get(id)
    if (previous === next) return
    if (previous) {
      this.guestPreviews.delete(id)
      previous.guests.delete(id)
      this.expirePreview(previous)
    }
    if (next) {
      next.guests.add(id)
      this.expirePreview(next)
      this.guestPreviews.set(id, next)
    }
  }

  ownsPreview(url: URL) {
    return url.hostname === '127.0.0.1' && this.activePreviews.has(Number(url.port))
  }

  remotePreviewAddress(raw: string) {
    const url = new URL(raw)
    const preview = this.ownsPreview(url) ? this.activePreviews.get(Number(url.port)) : undefined
    if (preview) { url.hostname = preview.remote.hostname; url.port = preview.remote.port }
    return url.href
  }

  private closePreviews() {
    this.previews.clear()
    for (const preview of this.activePreviews.values()) preview.forward.close()
  }

  dispose() {
    this.lifetime.abort()
    this.forward?.close()
  }

  disconnect() { this.forward?.close() }
}
