import { spawn, type ChildProcess } from 'node:child_process'
import { createWriteStream, type WriteStream } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'

const repo = fileURLToPath(new URL('../../../', import.meta.url))
const cli = join(repo, 'node_modules', '.bin', 'dsh')
const workspaceBin = fileURLToPath(new URL('../node_modules/.bin/', import.meta.url))
const archive = join(repo, 'dist', 'symphonai-bundle-0.1.0.tgz')
const profile = 'symphonai'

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
  private readonly home = resolve(process.env.DSH_HOME || join(homedir(), '.dsh'))

  private write(line: string) {
    // A readiness URL may arrive before its token is known. Strip URL queries
    // and fragments before writing even the first line of output.
    let safe = line.replace(/(https?:\/\/[^\s?#\x1b]+)[?#][^\s\x1b]*/gu, '$1?[redacted]')
    for (const secret of this.sensitive) safe = safe.replaceAll(secret, '[redacted]')
    this.log?.write(safe + '\n')
  }

  private launch(command: string, args: string[], observe?: (line: string) => void): Running {
    if (this.stopped) throw new Error('Shell is closing.')
    const child = spawn(command, args, {
      cwd: this.home, env: { ...process.env, DSH_HOME: this.home, PATH: workspaceBin + delimiter + (process.env.PATH ?? '') },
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

  async start(): Promise<HarnessHost> {
    this.sensitive.clear()
    const logs = join(homedir(), 'Library', 'Logs', 'SymphonAI')
    await Promise.all([mkdir(this.home, { recursive: true }), mkdir(logs, { recursive: true, mode: 0o700 })])
    if (this.stopped) throw new Error('Shell is closing.')
    if (!this.log) {
      const log = createWriteStream(join(logs, 'host.log'), { flags: 'a', mode: 0o600 })
      log.on('error', () => { if (this.log === log) this.log = undefined })
      this.log = log
    }
    let version = ''
    const check = this.launch('node', ['--version'], line => { version = line.trim() })
    const matchCode = await check.closed
    const match = /^v(\d+)\.(\d+)\.\d+$/.exec(version)
    if (matchCode !== 0 || !match || +match[1] < 24 || (+match[1] === 24 && +match[2] < 9)) {
      throw new Error('Node 24.9 or newer is required on PATH.')
    }
    const run = async (...args: string[]) => {
      if (await this.launch(cli, args).closed !== 0) throw new Error('Harness profile setup failed.')
    }
    const manifest = join(this.home, 'profiles', profile, 'package.json')
    const loadManifest = async () => JSON.parse(await readFile(manifest, 'utf8')) as { dependencies?: Record<string, unknown> }
    let settings = await loadManifest().catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return undefined
    })
    if (!settings) {
      await run('--profile', profile, '--from-default-profile', 'web', '--dump-config')
      settings = await loadManifest()
    }
    if (settings.dependencies?.['@symphonai/bundle']) await run('plugin', '--profile', profile, 'remove', '@symphonai/bundle')
    await run('plugin', '--profile', profile, 'add', archive)

    if (!this.overlay) {
      const directory = await mkdtemp(join(tmpdir(), 'symphonai-shell-'))
      if (this.stopped) { await rm(directory, { recursive: true, force: true }); throw new Error('Shell is closing.') }
      this.overlay = directory
      await writeFile(join(directory, 'preview.json'), JSON.stringify([{ insert: [{
        id: 'symphonai-native-preview', name: new URL('./preview-route.js', import.meta.url).href,
      }] }]), { mode: 0o600 })
    }
    let ready!: (url: URL) => void
    const url = new Promise<URL>(resolve => { ready = resolve })
    const host = this.launch(cli, ['--profile', profile, '--patch', join(this.overlay, 'preview.json'), '--no-open', '--port', '0'], line => {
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
    if (this.active) await this.terminate(this.active)
    if (this.overlay) await rm(this.overlay, { recursive: true, force: true })
    if (this.log) await new Promise<void>(resolve => this.log!.end(resolve))
  }
}
