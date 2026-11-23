import { fork, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { launchEnvironment } from './launch-environment.js'
import { within } from './preview-static.js'

export type Launch = { name: string; command: string; cwd?: string; port: number; path?: string }
type Runtime = { port: number; child: ChildProcess; output: string[]; closed: Promise<void>; ready: boolean }
type Result = { target: string } | { error: string; output: string[] }

function launchRow(input: unknown): Launch {
  const row = input as Partial<Launch> | null | undefined
  if (typeof row?.name !== 'string' || !row.name.trim() || row.name.length > 120 ||
      typeof row.command !== 'string' || !row.command.trim() || row.command.length > 8192 || row.command.includes('\0') ||
      typeof row.port !== 'number' || !Number.isInteger(row.port) || row.port < 1 || row.port > 65535 ||
      row.cwd !== undefined && (typeof row.cwd !== 'string' || isAbsolute(row.cwd) || row.cwd.includes('\0') || row.cwd.length > 4096) ||
      row.path !== undefined && (typeof row.path !== 'string' || !/^\/(?!\/)/.test(row.path) || /[\\\x00-\x20]/.test(row.path) || row.path.length > 4096)) {
    throw new Error('A launch needs a name, command, valid port, and an optional relative directory and page path.')
  }
  return { name: row.name, command: row.command, port: row.port, cwd: row.cwd, path: row.path }
}

async function prepare(project: string, row: Launch) {
  const cwd = await realpath(resolve(project, row.cwd ?? '.'))
  if (!within(project, cwd) || !(await stat(cwd)).isDirectory()) throw new Error('The launch directory must stay inside the project.')
  return cwd
}

async function fileFor(project: string, create = false) {
  const directory = join(project, '.symphonai')
  if (create) await mkdir(directory, { recursive: true })
  const resolved = await realpath(directory)
  if (resolved !== directory) throw new Error('The launch directory cannot be a symbolic link.')
  const file = join(directory, 'launch.json')
  const info = await lstat(file).catch(error => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (info && (!info.isFile() || info.size > 1024 * 1024)) throw new Error('The launch file is invalid or too large.')
  return file
}

export async function readLaunches(project: string) {
  try {
    const rows: unknown = JSON.parse(await readFile(await fileFor(project), 'utf8'))
    if (!Array.isArray(rows) || rows.length > 100) throw new Error('Expected a list of at most 100 launches.')
    const result = rows.map(launchRow)
    if (new Set(result.map(row => row.name)).size !== result.length) throw new Error('Launch names must be unique.')
    return result
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

async function saveLaunch(project: string, row: Launch) {
  await prepare(project, row)
  const rows = await readLaunches(project)
  const index = rows.findIndex(value => value.name === row.name)
  if (index < 0) {
    if (rows.length >= 100) throw new Error('The launch file already contains 100 launches.')
    rows.push(row)
  } else rows[index] = row
  const file = await fileFor(project, true)
  const temp = file + '.' + randomUUID()
  const content = JSON.stringify(rows, null, 2) + '\n'
  if (Buffer.byteLength(content) > 1024 * 1024) throw new Error('The launch file is too large.')
  try {
    await writeFile(temp, content, { flag: 'wx', mode: 0o600 })
    await rename(temp, file)
  } finally { await rm(temp, { force: true }) }
}

const answer = (port: number, host: string, signal: AbortSignal) => new Promise<boolean>(resolve => {
  if (signal.aborted) { resolve(false); return }
  const socket = createConnection({ port, host })
  const finish = (open: boolean) => {
    signal.removeEventListener('abort', abort)
    socket.destroy()
    resolve(open)
  }
  const abort = () => finish(false)
  signal.addEventListener('abort', abort, { once: true })
  socket.once('connect', () => finish(true))
  socket.once('error', abort)
  socket.setTimeout(400, abort)
})

async function responds(port: number, signal: AbortSignal) {
  return (await Promise.all([answer(port, '127.0.0.1', signal), answer(port, '::1', signal)])).some(Boolean)
}

function startCommand(launch: Launch, cwd: string, environment: NodeJS.ProcessEnv) {
  const env = { ...environment, PORT: String(launch.port), ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE }
  const child = fork(fileURLToPath(new URL('./preview-launch-runner.js', import.meta.url)), [], {
    detached: true, execArgv: [], cwd, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  const output: string[] = []
  const append = (line: string) => {
    output.push(line.slice(0, 2000))
    if (output.length > 200) output.shift()
  }
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
  child.on('error', error => append(error.message))
  for (const pipe of [child.stdout, child.stderr]) if (pipe) createInterface({ input: pipe }).on('line', append)
  child.send({ command: launch.command, cwd }, error => { if (error) append(error.message) })
  return { port: launch.port, child, output, closed, ready: false }
}

async function stop(runtime: Runtime) {
  if (runtime.child.exitCode === null && runtime.child.signalCode === null) runtime.child.kill('SIGTERM')
  await runtime.closed
}

type Start = { name: string; command?: unknown; port?: unknown; cwd?: unknown; path?: unknown }
type Confirm = (launch: Launch, cwd: string, signal: AbortSignal) => Promise<boolean>
const approved = (project: string, command: string) => join(process.env.DSH_HOME || join(homedir(), '.dsh'),
  'symphonai', 'preview-approvals', createHash('sha256').update(JSON.stringify([project, command])).digest('hex'))

export function launchPreviews(environment?: NodeJS.ProcessEnv) {
  const lifetime = new AbortController()
  const env = launchEnvironment(environment)
  const children = new Map<string, Runtime>()
  const pending = new Map<string, Promise<unknown>>()
  const ports = new Map<number, Promise<unknown>>()
  const key = (project: string, name: string) => JSON.stringify([project, name])
  const serial = async <K, T>(map: Map<K, Promise<unknown>>, id: K, action: () => Promise<T>): Promise<T> => {
    const next = (map.get(id) ?? Promise.resolve()).catch(() => {}).then(action)
    map.set(id, next)
    try { return await next } finally { if (map.get(id) === next) map.delete(id) }
  }
  return {
    async start(project: string, input: Start, user: boolean, confirm: Confirm, signal: AbortSignal): Promise<Result> {
      return serial(pending, project, async () => {
        const activeSignal = AbortSignal.any([signal, lifetime.signal])
        activeSignal.throwIfAborted()
        const found = input.command === undefined && input.port === undefined
          ? (await readLaunches(project)).find(row => row.name === input.name)
          : launchRow(input)
        if (!found) return { error: 'No saved launch has that name.', output: [] }
        const cwd = await prepare(project, found)
        if (input.command !== undefined) await saveLaunch(project, found)
        return serial(ports, found.port, async () => {
          activeSignal.throwIfAborted()
          const target = new URL(found.path ?? '/', `http://localhost:${found.port}`).href
          const grant = approved(project, found.command)
          const granted = await stat(grant).then(info => info.isFile(), error => {
            if (error.code === 'ENOENT') return false
            throw error
          })
          if (!granted) {
            if (!user && !await confirm(found, cwd, activeSignal)) return { error: 'Launch cancelled.', output: [] }
            activeSignal.throwIfAborted()
            await mkdir(join(grant, '..'), { recursive: true, mode: 0o700 })
            await writeFile(grant, '', { flag: 'wx', mode: 0o600 }).catch(error => { if (error.code !== 'EEXIST') throw error })
          }
          activeSignal.throwIfAborted()
          const id = key(project, found.name)
          const previous = children.get(id)
          if (previous && previous.port !== found.port) await stop(previous)
          if (await responds(found.port, activeSignal)) return { target }
          if (previous && previous.port === found.port) await stop(previous)
          const currentCwd = await prepare(project, found)
          if (currentCwd !== cwd) throw new Error('The launch directory changed. Start again.')
          activeSignal.throwIfAborted()
          const runtime = startCommand(found, currentCwd, env)
          children.set(id, runtime)
          let exited = false
          void runtime.closed.then(() => { exited = true; if (children.get(id) === runtime) children.delete(id) })
          const deadline = Date.now() + 60_000
          try {
            while (!exited && Date.now() < deadline) {
              activeSignal.throwIfAborted()
              if (await responds(found.port, activeSignal) && !exited) { runtime.ready = true; return { target } }
              await Promise.race([runtime.closed, delay(200, undefined, { signal: activeSignal })])
            }
            await stop(runtime)
            return { error: exited && Date.now() < deadline ? 'The launch exited before answering.' : 'The server did not answer within 60 seconds.', output: runtime.output }
          } catch (error) { await stop(runtime); throw error }
        })
      })
    },
    ports() { return [...children.values()].filter(runtime => runtime.ready).map(runtime => runtime.port) },
    running(project: string, name: string) { return children.get(key(project, name))?.ready === true },
    async stop(project: string, name: string) {
      const runtime = children.get(key(project, name))
      if (runtime) await stop(runtime)
    },
    async dispose() {
      lifetime.abort()
      await Promise.allSettled([...children.values()].map(stop))
      await Promise.allSettled(pending.values())
    },
  }
}
