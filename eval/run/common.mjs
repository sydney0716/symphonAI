import { spawn } from 'node:child_process'
import { appendFile, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from '../../node_modules/.pnpm/node_modules/yaml/dist/index.js'

export const repository = fileURLToPath(new URL('../../', import.meta.url)).replace(/\/$/u, '')
export const tasks = join(repository, 'eval/tasks')
export const here = fileURLToPath(new URL('./', import.meta.url))
export const readJSON = async file => JSON.parse(await readFile(file, 'utf8'))
export const yaml = async file => parse(await readFile(file, 'utf8'))
export const profileYAML = source => parse(source, {
  customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: value => ({ __jsExpr: value }) }],
})
export const now = () => new Date().toISOString()

export async function optional(file, read = readJSON) {
  return read(file).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
}

export async function json(file, value) {
  const temporary = file + '.' + process.pid + '.tmp'
  await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
  await rename(temporary, file)
}

export function line(file, value) {
  return appendFile(file, JSON.stringify(value) + '\n', { mode: 0o600 })
}

export async function lines(file) {
  const contents = await optional(file, path => readFile(path, 'utf8'))
  return (contents ?? '').split('\n').filter(Boolean).map(row => JSON.parse(row))
}

export function options(args, valued, switches = []) {
  const parsed = {}
  for (let i = 0; i < args.length; i++) {
    const key = args[i]
    if (Object.hasOwn(parsed, key)) throw new Error('Repeated option ' + key)
    if (switches.includes(key)) parsed[key] = true
    else if (valued.includes(key) && args[i + 1] && !args[i + 1].startsWith('--')) parsed[key] = args[++i]
    else throw new Error('Invalid option ' + key)
  }
  return parsed
}

export function subprocess(program, args, { input = '', ...options } = {}) {
  const child = spawn(program, args, { ...options, stdio: ['pipe', 'pipe', 'pipe'] })
  let stdout = ''
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
  child.stderr.resume()
  child.stdin.on('error', () => {})
  child.stdin.end(input)
  const done = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', code => resolve({ code, stdout }))
  })
  done.catch(() => {})
  return { child, done }
}

export function stop(child, signal = 'SIGTERM') {
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    try { process.kill(-child.pid, signal) }
    catch (error) { if (error.code !== 'ESRCH') throw error }
  }
}

export function fail(error) {
  console.error(error.message)
  process.exitCode = 1
}
