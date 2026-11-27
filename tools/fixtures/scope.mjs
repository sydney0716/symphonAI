import { spawn, spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { resolve, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

export const repo = fileURLToPath(new URL('../../', import.meta.url))
const spec = process.env.SYMPHONAI_FIXTURE_SPEC
if (spec && !/^[0-9]{2}[a-zA-Z][a-zA-Z0-9]*$/.test(spec)) throw new Error('Invalid fixture spec ID.')
const temporary = process.platform === 'darwin' ? '/private/tmp' : '/tmp'
const startedAt = pid => spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], {
  encoding: 'utf8', env: { PATH: process.env.PATH, LC_ALL: 'C' },
}).stdout?.trim()
const root = spec ? join(temporary, 'symphonai-' + spec, 'fixtures') : join(temporary, 'symphonai-fixtures-' + process.getuid())

export async function fixtureRoot() {
  for (const path of spec ? [resolve(root, '..'), root] : [root]) {
    await mkdir(path, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
    const info = await lstat(path)
    if (!info.isDirectory() || info.uid !== process.getuid()) throw new Error('Fixture directory must be privately owned.')
  }
  await writeFile(join(root, '.kit'), '', { flag: 'wx', mode: 0o600 }).catch(error => {
    if (error.code !== 'EEXIST') throw error
  })
  return root
}

export async function scope(name) {
  if (!/^[a-z][a-z-]*$/.test(name)) throw new Error('Invalid fixture name.')
  const dir = await mkdtemp(join(await fixtureRoot(), 'run-' + name + '-'))
  await writeFile(join(dir, 'owner'), JSON.stringify({ pid: process.pid, started: startedAt(process.pid) }), { mode: 0o600 })
  const callbacks = []
  let closing
  return {
    dir,
    defer: action => callbacks.unshift(action),
    close() {
      return closing ??= (async () => {
        const errors = []
        for (const action of callbacks) {
          try { await action() } catch (error) { errors.push(error) }
        }
        if (errors.length) throw new AggregateError(errors, 'A fixture could not be stopped.')
        await rm(dir, { recursive: true, force: true })
      })()
    },
  }
}

export function child(command, args, options = {}) {
  const proc = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], ...options })
  proc.stdin?.on('error', () => {})
  const closed = new Promise((accept, reject) => {
    proc.once('error', reject)
    proc.once('close', (code, signal) => accept({ code, signal }))
  })
  void closed.catch(() => {})
  return { proc, closed }
}

export function track(run, command, args, options = {}) {
  const task = child(command, args, { ...options, detached: true })
  run.defer(async () => {
    if (!task.proc.pid) return
    const kill = signal => {
      try { process.kill(-task.proc.pid, signal) } catch (error) { if (error.code !== 'ESRCH') throw error }
    }
    kill('SIGTERM')
    const timer = setTimeout(() => kill('SIGKILL'), 4000)
    try { await task.closed.catch(() => {}) } finally { clearTimeout(timer) }
  })
  if (task.proc.pid) {
    const started = startedAt(task.proc.pid)
    if (started) writeFileSync(join(run.dir, 'group-' + task.proc.pid), started, { mode: 0o600 })
  }
  return task
}

export async function command(executable, args, { input, timeout = 30_000, ...options } = {}) {
  const { proc, closed } = child(executable, args, options)
  const timer = setTimeout(() => proc.kill('SIGKILL'), timeout)
  const chunks = []
  proc.stdout?.on('data', chunk => chunks.push(chunk))
  proc.stderr?.resume()
  proc.stdin?.end(input)
  try {
    const { code } = await closed
    if (code !== 0) throw new Error(executable + ' exited with ' + (code ?? 'a signal') + '.')
    return Buffer.concat(chunks)
  } finally { clearTimeout(timer) }
}

export async function wait(check, message, timeout = 30_000, task) {
  const until = Date.now() + timeout
  while (Date.now() < until) {
    if (task && (task.proc.exitCode !== null || task.proc.signalCode !== null)) break
    const value = await Promise.resolve().then(check).catch(() => undefined)
    if (value) return value
    await sleep(100)
  }
  throw new Error(message)
}

export async function requireSpace() {
  const output = await command('df', ['-Pk', repo])
  const available = Number(String(output).trim().split('\n').at(-1).trim().split(/\s+/)[3])
  if (!(available >= 10 * 1024 * 1024)) throw new Error('Fixture needs at least 10 GiB free.')
}

export function fixtureEnv(dir, extra = {}) {
  return {
    HOME: dir, USERPROFILE: dir, TMPDIR: dir, XDG_CONFIG_HOME: join(dir, 'config'),
    XDG_CACHE_HOME: join(dir, 'cache'), XDG_DATA_HOME: join(dir, 'data'),
    PATH: process.env.PATH, LANG: 'en_US.UTF-8',
    npm_config_store_dir: join(repo, '.pnpm-store'), npm_config_prefer_offline: 'true',
    npm_config_registry: 'https://registry.npmjs.org',
    npm_config_cache_dir: join(homedir(), process.platform === 'darwin' ? 'Library/Caches' : '.cache', 'pnpm'),
    COREPACK_HOME: process.env.COREPACK_HOME ?? join(homedir(), '.cache/node/corepack'),
    ...extra,
  }
}

export async function clean(stopDocker) {
  const roots = [join(temporary, 'symphonai-fixtures-' + process.getuid())]
  for (const entry of await readdir(temporary, { withFileTypes: true })) {
    if (entry.isDirectory() && /^symphonai-[0-9]{2}[a-zA-Z][a-zA-Z0-9]*$/.test(entry.name)) {
      roots.push(join(temporary, entry.name, 'fixtures'))
    }
  }
  const owned = []
  for (const dir of roots) {
    const marker = await lstat(join(dir, '.kit')).catch(() => undefined)
    const info = await lstat(dir).catch(() => undefined)
    if (!info?.isDirectory() || info.uid !== process.getuid() || !marker?.isFile()) continue
    const entries = (await readdir(dir, { withFileTypes: true })).filter(entry => entry.isDirectory() && entry.name.startsWith('run-'))
    for (const entry of entries) {
      const raw = await readFile(join(dir, entry.name, 'owner'), 'utf8').catch(() => '{}')
      const owner = JSON.parse(raw)
      const pid = typeof owner === 'number' ? owner : owner.pid
      if (!Number.isSafeInteger(pid) || pid <= 0) continue
      try { process.kill(pid, 0) } catch (error) { if (error.code === 'ESRCH') continue; throw error }
      if (owner.started && startedAt(pid) !== owner.started) continue
      throw new Error('Stop active fixture processes before cleaning.')
    }
    owned.push({ dir, entries })
  }
  await stopDocker()
  for (const { dir, entries } of owned) {
    for (const entry of entries) {
      const run = join(dir, entry.name)
      for (const file of await readdir(run)) {
        const group = /^group-([1-9][0-9]*)$/.exec(file)
        if (!group) continue
        const pid = Number(group[1])
        const expected = await readFile(join(run, file), 'utf8')
        if (!expected || startedAt(pid) !== expected) continue
        const signal = name => {
          try { process.kill(-pid, name) } catch (error) { if (error.code !== 'ESRCH') throw error }
        }
        signal('SIGTERM')
        await sleep(1000)
        if (startedAt(pid) === expected) signal('SIGKILL')
      }
      await rm(run, { recursive: true, force: true })
    }
    await rm(join(dir, '.kit'))
    await rmdir(dir).catch(error => { if (error.code !== 'ENOTEMPTY') throw error })
  }
}
