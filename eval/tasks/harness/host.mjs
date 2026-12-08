import { spawn } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { homedir } from 'node:os'
import { extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'

const clock = fileURLToPath(new URL('./clock.cjs', import.meta.url))
const fixtures = fileURLToPath(new URL('../seed/fixtures/', import.meta.url))
const host = '127.0.0.1'

export function environment(scratch, overrides = {}) {
  return {
    PATH: process.env.PATH, HOME: scratch, TMPDIR: scratch, LANG: 'en_US.UTF-8', CI: '1',
    npm_config_cache: process.env.npm_config_cache ?? join(homedir(), '.npm'),
    ...overrides,
  }
}

export function launch(program, args, options, input) {
  const child = spawn(program, args, { stdio: ['pipe', 'pipe', 'pipe'], ...options })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8')
    stream.on('data', value => { output = (output + value).slice(-10_000_000) })
  }
  child.stdin.on('error', () => {})
  child.stdin.end(input)
  const done = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', code => resolve({ code, output }))
  })
  void done.catch(() => {})
  return { child, done, output: () => output }
}

export async function command(program, args, { timeoutMs = 360_000, ...options }, input) {
  const task = launch(program, args, options, input)
  const timeout = setTimeout(() => task.child.kill('SIGKILL'), timeoutMs)
  try { return await task.done }
  finally { clearTimeout(timeout) }
}

export function requireSuccess(result, label) {
  if (result.code === 0) return result.output
  const detail = result.output.trim().split('\n').find(line => /error|failed|not found/iu.test(line)) ?? ''
  throw new Error(label + ' exited with ' + (result.code ?? 'a signal') + '. ' + detail)
}

export async function eventually(read, message, duration = 8000) {
  const until = Date.now() + duration
  while (Date.now() < until) {
    const value = await read()
    if (value) return value
    await sleep(100)
  }
  throw new Error(message)
}

const mime = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.webp': 'image/webp', '.woff2': 'font/woff2', '.ico': 'image/x-icon',
}

async function serveFrontend(root) {
  let api
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost')
      if (url.pathname.startsWith('/api/')) {
        const forward = request(api + req.url, { method: req.method, headers: req.headers }, upstream => {
          res.writeHead(upstream.statusCode, upstream.headers)
          upstream.pipe(res)
        })
        forward.on('error', () => { res.writeHead(502).end() })
        req.pipe(forward)
        return
      }
      const file = resolve(root, '.' + decodeURIComponent(url.pathname))
      if (!file.startsWith(root + sep) && file !== root) return void res.writeHead(400).end()
      const found = await stat(file).catch(() => null)
      const source = found?.isFile() ? file : join(root, 'index.html')
      if (!found?.isFile() && extname(file)) return void res.writeHead(404).end()
      res.writeHead(200, { 'Content-Type': mime[extname(source)] ?? 'application/octet-stream' })
      createReadStream(source).on('error', () => res.destroy()).pipe(res)
    } catch {
      res.writeHead(500).end()
    }
  })
  await new Promise((accept, reject) => {
    server.once('error', reject)
    server.listen(0, host, accept)
  })
  return {
    origin: `http://${host}:${server.address().port}`,
    setApi: value => { api = value },
    close: () => new Promise(resolve => server.close(resolve)),
  }
}

export async function withProfile(repo, scratch, scenario, visit) {
  const dir = await mkdtemp(join(scratch, 'profile-'))
  const source = join(fixtures, scenario)
  const meta = JSON.parse(await readFile(join(source, 'metadata.json'), 'utf8'))
  let web, task
  try {
    const data = join(dir, 'data')
    await cp(join(source, 'data'), data, { recursive: true })
    await mkdir(join(dir, 'home'))
    web = await serveFrontend(join(repo, 'frontend/dist'))
    const env = environment(join(dir, 'home'), {
      TZ: meta.timezone, EVAL_NOW: meta.now, NODE_OPTIONS: '--require=' + JSON.stringify(clock),
      DATA_DIR: data, ORIGIN: web.origin, RP_ID: host, PORT: '0', PASSWORD_LOGIN: '1',
    })
    task = launch(process.execPath, ['server.js'], { cwd: join(repo, 'api'), env })
    const port = await eventually(() => {
      if (task.child.exitCode !== null) {
        throw new Error('openGym API exited during startup. ' + task.output().split('\n').find(line => /Error/u.test(line)))
      }
      return task.output().match(/gym-api on :(\d+)/u)?.[1]
    }, 'openGym API did not become ready.', 15_000)
    const api = `http://${host}:${port}`
    web.setApi(api)
    const readState = async () => {
      const response = await fetch(api + '/api/token/data', {
        headers: { Authorization: 'Bearer ' + meta.token },
        signal: AbortSignal.timeout(5000),
      })
      if (!response.ok) throw new Error('The seed token could not read the profile (' + response.status + ').')
      return (await response.json()).state
    }
    const seed = JSON.parse(await readFile(join(source, 'data', `state-${meta.uid}.json`), 'utf8'))
    return await visit({ meta, api, origin: web.origin, env, source, readState, seed })
  } finally {
    if (task) {
      task.child.kill('SIGKILL')
      await task.done.catch(() => {})
    }
    if (web) await web.close()
    await rm(dir, { recursive: true, force: true })
  }
}
