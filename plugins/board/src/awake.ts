import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'

export function keepAwake(file: string, log: (message: string) => void, releaseAfter = 120_000) {
  let enabled = true
  let busy = false
  let held = false
  let warned = false
  let disposed = false
  let child: ChildProcess | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const initialized = readFile(file, 'utf8').then(raw => {
    const saved: unknown = JSON.parse(raw)
    if (typeof saved !== 'boolean') throw new Error()
    enabled = saved
  }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') {
      enabled = false
      log('Could not read the keep-awake setting.')
    }
  })
  let updates = initialized
  const release = () => {
    clearTimeout(timer)
    const pid = child?.pid
    child = undefined
    held = false
    if (!pid) return
    try { process.kill(-pid, 'SIGTERM') }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
  }
  const update = () => {
    clearTimeout(timer)
    if (disposed || !enabled) { release(); return }
    if (!busy) {
      if (child) timer = setTimeout(release, releaseAfter)
      return
    }
    if (child) return
    // This shell runs only after logind has granted the inhibitor. Its marker
    // distinguishes an acquired lock from a failed systemd-inhibit process.
    const process = spawn('/usr/bin/systemd-inhibit', [
      '--what=sleep', '--who=SymphonAI', '--why=Agents are working',
      '/bin/sh', '-c', 'printf held; exec /bin/sleep infinity',
    ], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
    child = process
    process.stdout?.once('data', () => { if (child === process) held = true })
    const ended = () => {
      if (child !== process) return
      child = undefined
      held = false
      if (!warned) {
        warned = true
        log('Could not hold the Ubuntu sleep inhibitor.')
      }
    }
    process.once('error', ended)
    process.once('exit', ended)
  }
  const snapshot = () => ({ enabled, held })
  return {
    snapshot,
    async setBusy(value: boolean) {
      await initialized
      if (busy === value) return
      busy = value
      update()
    },
    async request(request: IncomingMessage, response: ServerResponse) {
      const reply = (status: number, payload: object = {}) => {
        response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        response.end(JSON.stringify(payload))
      }
      if (request.method === 'GET') { await updates; return reply(200, snapshot()) }
      if (request.method !== 'POST') { response.setHeader('Allow', 'GET, POST'); return reply(405) }
      try {
        let body = ''
        request.setEncoding('utf8')
        for await (const chunk of request.iterator({ destroyOnReturn: false })) {
          body += chunk
          if (body.length > 128) { request.resume(); return reply(413) }
        }
        const value: unknown = JSON.parse(body)
        if (typeof value !== 'boolean') return reply(400)
        const save = updates.then(async () => {
          const temporary = file + '.' + randomUUID()
          await mkdir(dirname(file), { recursive: true, mode: 0o700 })
          try {
            await writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' })
            await rename(temporary, file)
          } finally { await rm(temporary, { force: true }) }
          if (enabled !== value) {
            enabled = value
            update()
          }
        })
        updates = save.catch(() => {})
        await save
      } catch (error) { return reply(error instanceof SyntaxError ? 400 : 503) }
      return reply(200, snapshot())
    },
    dispose() { disposed = true; release() },
  }
}
