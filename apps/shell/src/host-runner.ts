import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream, type WriteStream } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createInterface } from 'node:readline'
import { patchCodec, selectModelRows } from './model-settings.js'
import { loginEnvironment } from './launch-environment.js'
import { HomeMigrationError, inspectHome, migrationNotice, pendingNotice, prepareHome } from './home-data.js'

const profile = 'symphonai'
// This overlay plugin starts even when the Preview plugin's services are unavailable.
const versionRoutePlugin = `
export const inject = ['webServer', 'connection']
export function apply(ctx, { pinned }) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/symphonai/harness-version',
    async handler(request, response) {
      const reply = (status, body = {}) => {
        response.writeHead(status, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' })
        response.end(JSON.stringify(body))
      }
      const rejection = ctx.connection.requestRejection(request)
      if (rejection !== undefined) return reply(rejection)
      if (request.method !== 'GET') { response.setHeader('Allow', 'GET'); return reply(405) }
      return reply(200, { pinned })
    },
  }))
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/symphonai/host-busy',
    async handler(request, response) {
      const rejection = ctx.connection.requestRejection(request)
      if (rejection !== undefined || request.method !== 'GET') {
        response.writeHead(rejection ?? 405).end()
        return
      }
      const busy = ctx.get('symphonaiBoard')?.busy
      const active = busy ? await busy.get() : ctx.get('agents')?.list().some(agent => agent.status === 'running') ?? false
      response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      response.end(JSON.stringify({ busy: active }))
    },
  }))
}
`
const missing = (error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error }

interface Running {
  child: ChildProcess
  closed: Promise<number | null>
}
export interface HarnessHost {
  url: URL
  exited: Promise<number | null>
}

export interface HostOptions {
  home: string
  legacy?: string
  userHome: string
  bin: string
  node: string
  cli: string
  archive: string
  plugin: string
  anchor: string
  pinned?: string
  loginEnvironment?: boolean
  log?: (line: string) => void
  port?: number
  publicUrl?: URL
}

export class HostRunner {
  private active?: Running
  private log?: WriteStream
  private overlay?: string
  private stopped = false
  private readonly sensitive = new Set<string>()
  private readonly home: string
  private readonly legacy?: string
  private readonly bin: string
  private readonly node: string
  private readonly cli: string
  private readonly archive: string
  private readonly plugin: string
  private readonly anchor: string
  private login?: NodeJS.ProcessEnv

  constructor(private readonly options: HostOptions) {
    const { home, legacy, bin, node, cli, archive, plugin, anchor } = options
    this.home = home
    this.legacy = legacy
    this.bin = bin
    this.node = node
    this.cli = cli
    this.archive = archive
    this.plugin = plugin
    this.anchor = anchor
  }

  private write(line: string) {
    // A readiness URL may arrive before its token is known. Strip URL queries
    // and fragments before writing even the first line of output.
    let safe = line.replace(/(https?:\/\/[^\s?#\x1b]+)[?#][^\s\x1b]*/gu, '$1?[redacted]')
    for (const secret of this.sensitive) safe = safe.replaceAll(secret, '[redacted]')
    if (this.options.log) this.options.log(safe)
    else this.log?.write(safe + '\n')
  }

  private launch(command: string, args: string[], observe?: (line: string) => void, home = this.home): Running {
    if (this.stopped) throw new Error('Shell is closing.')
    const child = spawn(command, args, {
      cwd: home, env: { ...process.env, DSH_HOME: home, PATH: this.bin + delimiter + (process.env.PATH ?? '') },
      stdio: ['ignore', 'pipe', 'pipe'], detached: true,
    })
    const running: Running = {
      child,
      closed: new Promise(resolve => {
        child.on('error', error => this.write(`Unable to start ${command}: ${(error as NodeJS.ErrnoException).code ?? 'unknown error'}`))
        child.once('close', code => {
          if (this.active === running) this.active = undefined
          resolve(code)
        })
      }),
    }
    this.active = running
    for (const stream of [child.stdout, child.stderr]) {
      createInterface({ input: stream }).on('line', line => {
        observe?.(line)
        this.write(line)
      })
    }
    return running
  }

  private async copyModelSettings(home: string, from: string, report = true): Promise<number> {
    const profiles = join(home, 'profiles')
    const target = join(profiles, profile, 'cordis.patch.yml')
    const marker = join(profiles, profile, '.desktop-model-settings-imported')
    if (await stat(marker).catch(missing)) return 0
    const read = (path: string) => readFile(path, 'utf8').catch(missing)
    const sourceProfiles = join(from, 'profiles')
    const sourceProfile = join(sourceProfiles, 'desktop')
    const desktop = join(sourceProfile, 'cordis.patch.yml')
    for (const directory of [sourceProfiles, sourceProfile]) {
      const info = await lstat(directory).catch(missing)
      if (!info) return 0
      if (!info.isDirectory()) throw new Error('Cannot read the Desktop profile patch for model settings import.')
    }
    const info = await lstat(desktop).catch(missing)
    if (!info) return 0
    if (!info.isFile()) throw new Error('Cannot read the Desktop profile patch for model settings import.')
    const codec = patchCodec(this.anchor)
    const parse = (text: string | void, name: string) => {
      try { return text === undefined ? [] : codec.parse(text) }
      catch { throw new Error(`Cannot read the ${name} profile patch for model settings import.`) }
    }
    const current = parse(await read(target), profile)
    if (current.some(row => row.id === 'llm-pi-ai' || row.insert?.some(entry => entry.id === 'llm-pi-ai'))) return 0

    const { copied, ids } = selectModelRows(parse(await read(desktop), 'Desktop'))
    if (!copied.length) return 0

    const temporary = target + '.' + randomUUID()
    try {
      await writeFile(temporary, codec.dump([...copied, ...current]), { flag: 'wx', mode: 0o600 })
      await rename(temporary, target)
      await writeFile(marker, '', { mode: 0o600 })
      if (report) this.write(`Imported Desktop model settings: ${[...ids].join(', ')}`)
      return copied.reduce((count, row) => count + (row.insert?.length ?? 1), 0)
    } finally { await rm(temporary, { force: true }) }
  }

  async start(showMigrationNotice?: (message: string) => Promise<unknown>): Promise<HarnessHost> {
    this.sensitive.clear()
    const logs = join(this.options.userHome, 'Library', 'Logs', 'SymphonAI')
    if (this.stopped) throw new Error('Shell is closing.')
    if (!this.options.log && !this.log) {
      await mkdir(logs, { recursive: true, mode: 0o700 })
      const log = createWriteStream(join(logs, 'host.log'), { flags: 'a', mode: 0o600 })
      log.on('error', () => { if (this.log === log) this.log = undefined })
      this.log = log
    }
    await inspectHome(this.home, this.legacy, line => this.write(line))
    let version = ''
    if (this.options.loginEnvironment) this.login ??= await loginEnvironment(this.node, () => this.write('Login shell environment unavailable. Using the launch environment and standard local paths.'))
    const check = this.launch(this.node, ['--version'], line => { version = line.trim() }, this.options.userHome)
    const matchCode = await check.closed
    const match = /^v(\d+)\.(\d+)\.\d+$/.exec(version)
    if (matchCode !== 0 || !match || +match[1] < 24 || (+match[1] === 24 && +match[2] < 9)) {
      throw new Error('Node 24.9 or newer is required on PATH.')
    }
    const runAt = async (home: string, ...args: string[]) => {
      if (await this.launch(this.cli, args, undefined, home).closed !== 0) throw new Error('Harness profile setup failed.')
    }
    const initialize = (home: string) => runAt(home, '--profile', profile, '--from-default-profile', 'web', '--dump-config')
    await prepareHome(this.home, this.legacy, async (stage, legacy) => {
      await initialize(stage)
      try { return await this.copyModelSettings(stage, legacy, false) }
      catch (error) {
        if (error instanceof Error && /^(?:Cannot read|Desktop model settings import stopped)/.test(error.message)) {
          throw new HomeMigrationError(error.message, { cause: error })
        }
        throw error
      }
    }, line => this.write(line))
    const notice = join(this.home, pendingNotice)
    if (showMigrationNotice && await stat(notice).catch(missing)) {
      await showMigrationNotice(migrationNotice)
      if (this.stopped) throw new Error('Shell is closing.')
      await rm(notice, { force: true })
    }
    const run = (...args: string[]) => runAt(this.home, ...args)
    const manifest = join(this.home, 'profiles', profile, 'package.json')
    const loadManifest = async () => JSON.parse(await readFile(manifest, 'utf8')) as { dependencies?: Record<string, unknown> }
    let settings = await loadManifest().catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return undefined
    })
    if (!settings) {
      await initialize(this.home)
      settings = await loadManifest()
    }
    try { await this.copyModelSettings(this.home, this.home) }
    catch (error) {
      const message = error instanceof Error && /^(?:Cannot read|Desktop model settings import stopped)/.test(error.message)
        ? error.message : 'Desktop model settings import failed.'
      this.write(message)
      throw new Error(message)
    }
    if (this.options.port !== undefined) {
      const incoming = join(this.home, 'symphonai', '.incoming-model-rows.json')
      const raw = await readFile(incoming, 'utf8').catch(missing)
      if (raw !== undefined) {
        const codec = patchCodec(this.anchor)
        const { copied } = selectModelRows(codec.parse(raw))
        const target = join(this.home, 'profiles', profile, 'cordis.patch.yml')
        const present = await readFile(target, 'utf8').catch(missing)
        const rows = present === undefined ? [] : codec.parse(present)
        const temporary = target + '.' + randomUUID()
        try {
          await writeFile(temporary, codec.dump([...copied, ...rows]), { flag: 'wx', mode: 0o600 })
          await rename(temporary, target)
          await rm(incoming, { force: true })
        } finally { await rm(temporary, { force: true }) }
      }
    }
    const installed = settings.dependencies?.['@symphonai/bundle']
    const profileDirectory = join(this.home, 'profiles', profile)
    const localArchive = join(profileDirectory, '.symphonai-bundle.tgz')
    const stamp = localArchive + '.sha256'
    const bytes = await readFile(this.archive)
    const digest = createHash('sha256').update(bytes).digest('hex')
    if ((installed !== 'file:.symphonai-bundle.tgz' && installed !== 'file:' + localArchive) ||
        (await readFile(stamp, 'utf8').catch(missing))?.trim() !== digest || !await stat(localArchive).catch(missing)) {
      const stagedArchive = localArchive + '.' + randomUUID() + '.tgz'
      const stagedStamp = stamp + '.' + randomUUID()
      await rm(stamp, { force: true })
      if (installed) await run('plugin', '--profile', profile, 'remove', '@symphonai/bundle')
      try {
        await writeFile(stagedArchive, bytes, { flag: 'wx', mode: 0o600 })
        await rename(stagedArchive, localArchive)
        await run('plugin', '--profile', profile, 'add', localArchive)
        await writeFile(stagedStamp, digest + '\n', { flag: 'wx', mode: 0o600 })
        await rename(stagedStamp, stamp)
      } finally {
        await Promise.all([stagedArchive, stagedStamp].map(path => rm(path, { force: true })))
      }
    }

    if (!this.overlay) {
      const require = createRequire(this.anchor)
      const pinned: string = this.options.pinned ?? require('@deepseek-ai/dsh/package.json').version
      const directory = await mkdtemp(join(tmpdir(), 'symphonai-shell-'))
      if (this.stopped) { await rm(directory, { recursive: true, force: true }); throw new Error('Shell is closing.') }
      this.overlay = directory
      const versionPlugin = join(directory, 'harness-version.mjs')
      await writeFile(versionPlugin, versionRoutePlugin, { mode: 0o600 })
      await writeFile(join(directory, 'preview.json'), JSON.stringify([{ insert: [
        { id: 'symphonai-native-preview', name: this.plugin, config: { launchEnvironment: this.login } },
        { id: 'symphonai-harness-version', name: pathToFileURL(versionPlugin).href, config: { pinned } },
      ] }]), { mode: 0o600 })
    }
    let ready!: (url: URL) => void
    const url = new Promise<URL>(resolve => { ready = resolve })
    const { port, publicUrl } = this.options
    const args = ['--profile', profile, '--patch', join(this.overlay, 'preview.json'), '--no-open', '--port', String(port ?? 0)]
    if (port !== undefined) args.push('--host', '127.0.0.1')
    if (publicUrl) args.push('--public-url', publicUrl.href, '--trusted-host', publicUrl.host)
    const host = this.launch(this.cli, args, line => {
      const announced = /dsh web: (https?:\/\/[^\s\x1b]+)/u.exec(line)?.[1]
      if (!announced) return
      try {
        const parsed = new URL(announced)
        for (const value of parsed.searchParams.values()) if (value) this.sensitive.add(value)
        if (port && publicUrl && parsed.origin === publicUrl.origin && parsed.pathname === publicUrl.pathname) {
          const local = new URL('http://127.0.0.1:' + port)
          local.search = parsed.search
          ready(local)
        } else if (parsed.protocol === 'http:' && !parsed.username && !parsed.password &&
            ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) && parsed.port) ready(parsed)
      } catch { /* Ignore invalid readiness announcements. */ }
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const initialized = await Promise.race([
        url,
        host.closed.then(() => { throw new Error('Harness stopped during startup.') }),
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('Harness startup timed out.')), 60_000) }),
      ])
      return { url: initialized, exited: host.closed }
    } catch (error) {
      await this.terminate(host)
      throw error
    } finally { clearTimeout(timer) }
  }

  private async terminate(running: Running) {
    const signal = (value: NodeJS.Signals) => {
      if (running.child.pid) {
        try { process.kill(-running.child.pid, value) } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') this.write('Unable to signal Harness.')
        }
      }
    }
    if (running.child.exitCode !== null || running.child.signalCode !== null) return
    signal('SIGTERM')
    const timer = setTimeout(() => signal('SIGKILL'), 10_000)
    try { await running.closed } finally { clearTimeout(timer) }
  }

  async dispose() {
    this.stopped = true
    if (this.active) await this.terminate(this.active)
    if (this.overlay) await rm(this.overlay, { recursive: true, force: true })
    if (this.log) await new Promise<void>(resolve => this.log!.end(resolve))
  }
}
