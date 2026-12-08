#!/usr/bin/env node
import { spawn, execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'

const stateDirectory = process.env.SYMPHONAI_DRIVE_STATE ?? `/tmp/symphonai-drive-${process.getuid()}`
const stateFile = join(stateDirectory, 'state.json')

function options(args, keys) {
  const result = {}
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index]
    const value = args[index + 1]
    if (!keys.includes(key) || value === undefined || result[key] !== undefined) throw new Error('Invalid options.')
    result[key] = value
  }
  return result
}

async function serve(args) {
  const parsed = options(args, ['--cwd', '--dsh-home', '--fixture-patch', '--usage-ledger', '--driver-plugin', '--config-patch'])
  if (!parsed['--cwd']) throw new Error('Usage: drive serve --cwd <project> [--dsh-home <dir>] [--usage-ledger <file>]')
  const cwd = await realpath(parsed['--cwd'])
  if (!(await stat(cwd)).isDirectory()) throw new Error('The project must be a directory.')
  const dshHome = resolve(parsed['--dsh-home'] ?? process.env.DSH_HOME ?? join(homedir(), '.dsh'))
  await stat(join(dshHome, 'profiles/symphonai-test/package.json')).catch(() => { throw new Error('Run tools/drive/setup.sh for this home first.') })
  const cli = process.env.SYMPHONAI_DRIVE_CLI ?? '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
  const pin = JSON.parse(await readFile(new URL('../../bundle/package.json', import.meta.url), 'utf8')).engines.dsh
  if (execFileSync(cli, ['--version'], { cwd, encoding: 'utf8' }).trim() !== pin) throw new Error('Use the pinned Harness CLI.')
  try {
    await mkdir(stateDirectory, { mode: 0o700 })
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    throw new Error('A driver state directory already exists. Stop its host before starting another.')
  }

  let directory, host, exited
  const shutdown = () => host?.kill('SIGTERM')
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  try {
    const temporary = tmpdir()
    const socketRoot = Buffer.byteLength(join(temporary, 'sd-000000/control.sock')) < 104 ? temporary : '/tmp'
    directory = await mkdtemp(join(socketRoot, 'sd-'))
    const overlay = join(directory, 'driver.json')
    await writeFile(overlay, JSON.stringify([{ insert: [{
      id: 'symphonai-drive', name: parsed['--driver-plugin']
        ? pathToFileURL(await realpath(parsed['--driver-plugin'])).href
        : new URL('./driver-plugin.mjs', import.meta.url).href,
      config: { directory, cwd },
    }] }]), { mode: 0o600 })
    const flags = ['--profile', 'symphonai-test']
    if (parsed['--config-patch']) flags.push('--patch', await realpath(parsed['--config-patch']))
    if (parsed['--fixture-patch']) flags.push('--patch', await realpath(parsed['--fixture-patch']))
    flags.push('--patch', overlay, '--no-open', '--port', '0')
    const env = { ...process.env, DSH_HOME: dshHome }
    if (parsed['--usage-ledger'] !== undefined) env.SYMPHONAI_USAGE_LEDGER = resolve(parsed['--usage-ledger'])
    host = spawn(cli, flags, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    exited = new Promise(resolveExit => {
      host.once('error', error => resolveExit({ error: error.message }))
      host.once('close', (code, signal) => resolveExit({ code, signal }))
    })
    let url
    let failure = ''
    for (const stream of [host.stdout, host.stderr]) {
      createInterface({ input: stream }).on('line', line => {
        const match = line.match(/dsh web: (https?:\/\/[^\s\u001b]+)/u)
        if (match) url = match[1]
        else if (/fatal load|Error:|cannot get|required service/u.test(line)) failure = line.slice(0, 300)
      })
    }
    const deadline = Date.now() + 45_000
    let ready
    while (!ready || (!url && !parsed['--driver-plugin'])) {
      const done = await Promise.race([exited.then(result => ({ result })), sleep(100)])
      if (done) throw new Error('Host exited during startup. ' + (failure || JSON.stringify(done.result)))
      if (Date.now() >= deadline) throw new Error('Driver did not become ready. ' + failure)
      if (!ready) {
        const text = await readFile(join(directory, 'ready.json'), 'utf8').catch(error => {
          if (error.code !== 'ENOENT') throw error
        })
        if (text) ready = JSON.parse(text)
      }
    }
    await writeFile(stateFile, JSON.stringify(ready), { mode: 0o600, flag: 'wx' })
    console.log('Session ' + ready.sessionId)
    console.log('Socket ' + ready.socketPath)
    if (url && !parsed['--driver-plugin']) console.log('Web ' + url)
    const result = await exited
    if (result.code !== 0) throw new Error('Host exited unexpectedly. ' + (failure || JSON.stringify(result)))
  } finally {
    if (host && host.exitCode === null && host.signalCode === null) {
      shutdown()
      await exited
    }
    if (directory) await rm(directory, { recursive: true, force: true })
    await rm(stateDirectory, { recursive: true, force: true })
    process.off('SIGINT', shutdown)
    process.off('SIGTERM', shutdown)
  }
}

function parseRequest(action, args) {
  if (action === 'say' && args.length === 1) return { action, text: args[0] }
  if (action === 'answer' && args[0]) {
    const [id, kind, text] = args
    if (kind === '--custom' && args.length === 3) return { action, id, custom: text }
    if (kind === '--skip' && args.length === 2) return { action, id, skip: true }
    if (kind && args.length === 2 && !kind.startsWith('--')) return { action, id, selected: [kind] }
  }
  if (action === 'wait') {
    const parsed = options(args, ['--timeout'])
    return { action, timeoutMs: parsed['--timeout'] === undefined ? undefined : Number(parsed['--timeout']) * 1000 }
  }
  if (['status', 'stop'].includes(action) && !args.length) return { action }
  throw new Error('Usage: drive <serve|say|answer|wait|status|stop> …')
}

async function send(request) {
  const { socketPath } = JSON.parse(await readFile(stateFile, 'utf8').catch(error => {
    if (error.code === 'ENOENT') throw new Error('No driver is running. Start drive serve first.')
    throw error
  }))
  const response = await new Promise((resolveResponse, reject) => {
    const socket = createConnection(socketPath)
    socket.setEncoding('utf8')
    socket.once('error', reject)
    socket.once('connect', () => socket.write(JSON.stringify(request) + '\n'))
    let text = ''
    socket.on('data', chunk => { text += chunk })
    socket.once('end', () => {
      try { resolveResponse(JSON.parse(text)) }
      catch { reject(new Error('Driver closed without a response.')) }
    })
  })
  for (const event of response.events ?? []) console.log(event)
  if (response.result) console.log(response.result)
  if (response.state) {
    const { sessionId, leader, planMode, agents, questions } = response.state
    console.log(`Session ${sessionId} · Leader ${leader} · Plan mode ${planMode ? 'on' : 'off'}`)
    for (const agent of agents) console.log(`Agent ${agent.id} · ${agent.status}`)
    for (const question of questions) console.log(`Pending ${question.id}: ${question.text} [${question.options.join(' | ')}]`)
  }
  if (response.error) throw new Error(response.error)
}

try {
  const [action, ...args] = process.argv.slice(2)
  if (action === 'serve') await serve(args)
  else await send(parseRequest(action, args))
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
