import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { dirname } from 'node:path'
import { promisify } from 'node:util'
import type { IncomingMessage, ServerResponse } from 'node:http'

const exec = promisify(execFile)
const inhibitSleep = 'org.freedesktop.login1.inhibit-block-sleep'

async function permissionInstructions() {
  const { username } = userInfo()
  // The legacy identity syntax accepts lists and wildcards. Only interpolate
  // a literal account name that is safe in both formats.
  if (!/^[A-Za-z0-9_.-]+\$?$/.test(username)) return
  const { stdout } = await exec('/usr/bin/pkaction', ['--version'], {
    env: { ...process.env, LC_ALL: 'C' }, timeout: 2000,
  })
  const version = /^pkaction version (\d+)(?:\.\d+)*\s*$/.exec(stdout)
  if (!version) return
  const modern = Number(version[1]) >= 121
  const path = modern ? '/etc/polkit-1/rules.d/50-symphonai-keep-awake.rules'
    : '/etc/polkit-1/localauthority/50-local.d/50-symphonai-keep-awake.pkla'
  const rule = modern ? `polkit.addRule(function(action, subject) {
    if (action.id === "${inhibitSleep}" && subject.user === ${JSON.stringify(username)}) {
        return polkit.Result.YES;
    }
});` : `[SymphonAI keep awake]
Identity=unix-user:${username}
Action=${inhibitSleep}
ResultAny=yes
ResultInactive=yes
ResultActive=yes`
  return { rule, command: `sudo tee ${path} >/dev/null <<'SYMPHONAI_KEEP_AWAKE'\n${rule}\nSYMPHONAI_KEEP_AWAKE` }
}

export function keepAwake(file: string, log: (message: string) => void, releaseAfter = 120_000) {
  let enabled = true
  let busy = false
  let held = false
  let warned = false
  let needsPermission = false
  let working = false
  let instructions: ReturnType<typeof permissionInstructions> | undefined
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
    const inhibitor = spawn('/usr/bin/systemd-inhibit', [
      '--what=sleep', '--who=SymphonAI', '--why=Agents are working',
      '/bin/sh', '-c', 'printf held; exec /bin/sleep infinity',
    ], { detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, LC_ALL: 'C' } })
    child = inhibitor
    let diagnostic = ''
    inhibitor.stderr?.setEncoding('utf8').on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-2048) })
    inhibitor.stdout?.once('data', () => {
      if (child !== inhibitor) return
      held = true
      working = true
      needsPermission = false
    })
    const ended = () => {
      if (child !== inhibitor) return
      child = undefined
      held = false
      if (/^Failed to inhibit: (?:Access denied|Permission denied|Interactive authentication required)\.?$/mi.test(diagnostic)) {
        needsPermission = true
        working = false
        instructions ??= permissionInstructions().catch(() => undefined)
      }
      if (!warned) {
        warned = true
        log('Could not hold the Ubuntu sleep inhibitor.')
      }
    }
    inhibitor.once('error', ended)
    inhibitor.once('close', ended)
  }
  const snapshot = () => ({ enabled, held })
  const status = async () => {
    const permission = needsPermission ? await instructions : undefined
    return { ...snapshot(), working, needsPermission, permission: needsPermission ? permission : undefined }
  }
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
      if (request.method === 'GET') { await updates; return reply(200, await status()) }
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
      return reply(200, await status())
    },
    dispose() { disposed = true; release() },
  }
}
