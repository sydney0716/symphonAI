import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createWriteStream, type WriteStream } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createInterface } from 'node:readline'
import { loginEnvironment } from './launch-environment.js'
import { defaultHomeName, HomeMigrationError, inspectHome, migrationNotice, pendingNotice, prepareHome } from './home-data.js'
import { refreshHarnessUpdates } from './harness-updates.js'

const repo = fileURLToPath(new URL('../../../', import.meta.url))
const archiveName = 'symphonai-bundle-0.1.0.tgz'
const profile = 'symphonai'
// This overlay plugin starts even when the Preview plugin's services are unavailable.
const updateRoutePlugin = `
import { readFile } from 'node:fs/promises'
export const inject = ['webServer', 'connection']
export function apply(ctx, { pinned, cache }) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/symphonai/harness-update',
    async handler(request, response) {
      const reply = (status, body = {}) => {
        response.writeHead(status, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' })
        response.end(JSON.stringify(body))
      }
      const rejection = ctx.connection.requestRejection(request)
      if (rejection !== undefined) return reply(rejection)
      if (request.method !== 'GET') { response.setHeader('Allow', 'GET'); return reply(405) }
      const cached = await readFile(cache, 'utf8').then(JSON.parse).catch(() => undefined)
      const available = cached?.pinned === pinned && typeof cached.available === 'string' ? cached.available : undefined
      return reply(200, { pinned, available })
    },
  }))
}
`
const modelRows = new Set(['llm-pi-ai', 'agent-default-model', 'ui-settings-account', 'symphonai-board'])
const missing = (error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error }

type PatchRow = { id?: string; insert?: PatchRow[]; [key: string]: unknown }
class YamlExpression { constructor(readonly text: string) {} }
function patchCodec(anchor: string) {
  // Use the YAML parser already shipped with the pinned CLI.
  const require = createRequire(anchor)
  const yaml = createRequire(require.resolve('@deepseek-ai/dsh/package.json'))('js-yaml') as {
    Type: new (tag: string, options: object) => object
    JSON_SCHEMA: { extend(types: object[]): object }
    load(text: string, options: object): unknown
    dump(value: unknown, options: object): string
  }
  const schema = yaml.JSON_SCHEMA.extend([new yaml.Type('tag:yaml.org,2002:js', {
    kind: 'scalar', construct: (value: string) => new YamlExpression(value),
    instanceOf: YamlExpression, represent: (value: YamlExpression) => value.text,
  })])
  return {
    parse(text: string): PatchRow[] {
      const rows = yaml.load(text, { schema })
      if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
        throw new Error('Expected a patch list.')
      }
      return rows
    },
    dump: (rows: PatchRow[]) => yaml.dump(rows, { schema, lineWidth: -1 }),
  }
}

function containsCredential(value: unknown, key = '', seen = new Set<object>()): boolean {
  if (value instanceof YamlExpression) return true
  const field = key.replace(/[^a-z0-9]/gi, '').toLowerCase()
  if (typeof value === 'string') {
    if (/(?:env|ref)$/.test(field) && /(?:key|token|secret|credential|password)/.test(field)) {
      return !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)
    }
    if (/^(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|AIza|eyJ[A-Za-z0-9_-]+\.)|^(?:Bearer|Basic)\s+\S+|-----BEGIN [A-Z ]*PRIVATE KEY-----/i.test(value)) return true
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
      const url = URL.parse(value)
      if (url && (url.username || url.password || [...url.searchParams.keys()].some(name =>
        /key|token|secret|password|credential|signature/i.test(name)))) return true
    }
  }
  if (value == null || value === '') return false
  if (/(?:apikey|authorization|credential(?:s|value)?|cookie|password|passwd|secret|token|privatekey)$/.test(field)) return true
  if (typeof value !== 'object' || seen.has(value)) return false
  seen.add(value)
  return Object.entries(value).some(([name, child]) => containsCredential(child, name, seen))
}

interface Running {
  child: ChildProcess
  closed: Promise<number | null>
}
export interface HarnessHost {
  url: URL
  exited: Promise<number | null>
}

export class Harness {
  private active?: Running
  private log?: WriteStream
  private overlay?: string
  private stopped = false
  private readonly sensitive = new Set<string>()
  private readonly home: string
  private readonly legacy?: string
  private readonly shutdown = new AbortController()
  private updates?: Promise<void>
  private readonly bin: string
  private readonly node: string
  private readonly cli: string
  private readonly archive: string
  private readonly plugin: string
  private readonly anchor: string
  private login?: NodeJS.ProcessEnv

  constructor(private readonly resources?: string, private readonly userHome = homedir()) {
    this.home = resolve(process.env.DSH_HOME || join(userHome, defaultHomeName))
    this.legacy = process.env.DSH_HOME ? undefined : join(userHome, '.dsh')
    const runtime = resources ? join(resources, 'runtime') : undefined
    this.bin = runtime ? join(runtime, 'bin') : fileURLToPath(new URL('../node_modules/.bin/', import.meta.url))
    this.node = runtime ? join(this.bin, 'node') : 'node'
    this.cli = runtime ? join(this.bin, 'dsh') : join(repo, 'node_modules', '.bin', 'dsh')
    this.archive = resources ? join(resources, archiveName) : join(repo, 'dist', archiveName)
    this.plugin = resources ? pathToFileURL(join(resources, 'host', 'preview-route.js')).href : new URL('./preview-route.js', import.meta.url).href
    this.anchor = runtime ? join(runtime, 'package.json') : import.meta.url
  }

  private write(line: string) {
    // A readiness URL may arrive before its token is known. Strip URL queries
    // and fragments before writing even the first line of output.
    let safe = line.replace(/(https?:\/\/[^\s?#\x1b]+)[?#][^\s\x1b]*/gu, '$1?[redacted]')
    for (const secret of this.sensitive) safe = safe.replaceAll(secret, '[redacted]')
    this.log?.write(safe + '\n')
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

    const copied: PatchRow[] = []
    const ids = new Set<string>()
    const select = (row: PatchRow) => {
      if (!row?.id || !modelRows.has(row.id)) return false
      if (containsCredential(row)) throw new Error(`Desktop model settings import stopped at ${row.id}. Use a credential reference in Desktop Settings.`)
      ids.add(row.id)
      return true
    }
    for (const row of parse(await read(desktop), 'Desktop')) {
      if (Array.isArray(row.insert)) {
        const insert = row.insert.filter(select)
        if (insert.length) copied.push({ id: row.id, insert })
      } else if (select(row)) copied.push(row)
    }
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
    const logs = join(this.userHome, 'Library', 'Logs', 'SymphonAI')
    await mkdir(logs, { recursive: true, mode: 0o700 })
    if (this.stopped) throw new Error('Shell is closing.')
    if (!this.log) {
      const log = createWriteStream(join(logs, 'host.log'), { flags: 'a', mode: 0o600 })
      log.on('error', () => { if (this.log === log) this.log = undefined })
      this.log = log
    }
    await inspectHome(this.home, this.legacy, line => this.write(line))
    let version = ''
    if (this.resources) this.login ??= await loginEnvironment(this.node, () => this.write('Login shell environment unavailable. Using the launch environment and standard local paths.'))
    const check = this.launch(this.node, ['--version'], line => { version = line.trim() }, this.userHome)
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
      this.shutdown.signal.throwIfAborted()
      await rm(notice, { force: true })
    }
    const pinned: string = createRequire(this.anchor)('@deepseek-ai/dsh/package.json').version
    const cache = join(this.home, 'symphonai', 'harness-update.json')
    this.updates ??= refreshHarnessUpdates(cache, pinned, this.shutdown.signal, line => this.write(line))
      .catch(() => { if (!this.stopped) this.write('Harness update status could not be saved.') })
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
    if (settings.dependencies?.['@symphonai/bundle']) await run('plugin', '--profile', profile, 'remove', '@symphonai/bundle')
    await run('plugin', '--profile', profile, 'add', this.archive)

    if (!this.overlay) {
      const directory = await mkdtemp(join(tmpdir(), 'symphonai-shell-'))
      if (this.stopped) { await rm(directory, { recursive: true, force: true }); throw new Error('Shell is closing.') }
      this.overlay = directory
      const updatePlugin = join(directory, 'harness-update.mjs')
      await writeFile(updatePlugin, updateRoutePlugin, { mode: 0o600 })
      await writeFile(join(directory, 'preview.json'), JSON.stringify([{ insert: [
        { id: 'symphonai-native-preview', name: this.plugin, config: { launchEnvironment: this.login } },
        { id: 'symphonai-harness-update', name: pathToFileURL(updatePlugin).href, config: { pinned, cache } },
      ] }]), { mode: 0o600 })
    }
    let ready!: (url: URL) => void
    const url = new Promise<URL>(resolve => { ready = resolve })
    const host = this.launch(this.cli, ['--profile', profile, '--patch', join(this.overlay, 'preview.json'), '--no-open', '--port', '0'], line => {
      const announced = /dsh web: (https?:\/\/[^\s\x1b]+)/u.exec(line)?.[1]
      if (!announced) return
      try {
        const parsed = new URL(announced)
        for (const value of parsed.searchParams.values()) if (value) this.sensitive.add(value)
        if (parsed.protocol === 'http:' && !parsed.username && !parsed.password &&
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
    this.shutdown.abort()
    if (this.active) await this.terminate(this.active)
    if (this.overlay) await rm(this.overlay, { recursive: true, force: true })
    await this.updates
    if (this.log) await new Promise<void>(resolve => this.log!.end(resolve))
  }
}
