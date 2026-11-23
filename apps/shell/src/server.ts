import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { defaultHomeName } from './home-data.js'
import { HostRunner } from './host-runner.js'

const resources = fileURLToPath(new URL('../', import.meta.url))
const home = resolve(process.env.DSH_HOME || join(homedir(), defaultHomeName))
const state = join(home, 'symphonai')
const runtime = join(resources, 'runtime')
const bin = join(runtime, 'bin')
const metadata = join(state, 'server.json')

async function freePort() {
  const listener = createServer()
  return new Promise<number>((resolve, reject) => {
    listener.once('error', reject)
    listener.listen(0, '127.0.0.1', () => {
      const address = listener.address()
      listener.close(error => {
        if (error) reject(error)
        else if (address && typeof address !== 'string') resolve(address.port)
        else reject(new Error('Could not reserve a server port.'))
      })
    })
  })
}

async function publish(file: string, content: string) {
  const temporary = file + '.' + randomUUID()
  try {
    await writeFile(temporary, content, { flag: 'wx', mode: 0o600 })
    await rename(temporary, file)
  } finally { await rm(temporary, { force: true }) }
}

async function run() {
  process.env.SYMPHONAI_UBUNTU_SERVER = '1'
  await mkdir(state, { recursive: true, mode: 0o700 })
  await rm(metadata, { force: true })
  const portFile = join(state, 'server-port')
  const saved = await readFile(portFile, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  const port = saved === undefined ? await freePort() : Number(saved)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('The saved server port is invalid.')
  if (saved === undefined) await publish(portFile, String(port) + '\n')
  const { version, commit, dsh: harness } = JSON.parse(await readFile(join(resources, 'versions.json'), 'utf8'))
  const phone = await readFile(join(state, 'phone.json'), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  let publicUrl: URL | undefined
  if (phone !== undefined) {
    const { domain, externalPort } = JSON.parse(phone) as { domain: unknown; externalPort: unknown }
    if (typeof domain !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.duckdns\.org$/.test(domain) ||
        typeof externalPort !== 'number' || !Number.isInteger(externalPort) || externalPort < 1024 || externalPort > 65535) {
      throw new Error('Invalid phone access configuration.')
    }
    publicUrl = new URL(`https://${domain}:${externalPort}/`)
  }
  const runner = new HostRunner({
    home, userHome: homedir(), bin, node: join(resources, 'node'), cli: join(bin, 'dsh'),
    anchor: join(runtime, 'package.json'), archive: join(resources, 'symphonai-bundle-0.1.0.tgz'),
    plugin: pathToFileURL(join(resources, 'lib', 'preview-route.js')).href, port, publicUrl, log: line => console.log(line),
  })
  let stopping = false
  const stop = () => { stopping = true; void runner.dispose() }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  try {
    const host = await runner.start()
    if (stopping) return
    const token = host.url.searchParams.get('token')
    if (!token) throw new Error('Harness did not provide a launch token.')
    await publish(metadata, JSON.stringify({ port, token, version, commit, harness, pid: process.pid }) + '\n')
    await host.exited
    if (!stopping) throw new Error('Harness stopped unexpectedly.')
  } finally {
    await runner.dispose()
    await rm(metadata, { force: true })
  }
}

run().catch(error => {
  // Never render startup URLs or arbitrary nested errors here.
  const message = error instanceof Error ? error.message : 'Unknown startup failure.'
  console.error('SymphonAI server: ' + message.replace(/https?:\/\/\S+/g, '[address masked]'))
  process.exitCode = 1
})
