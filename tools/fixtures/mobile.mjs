import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { command, fixtureEnv, repo } from './scope.mjs'

const require = createRequire(import.meta.url)

// Reuse the packed Board listener with a small catalog in place of a desktop transport.
export async function mobileRelay(run, { title = 'Fixture Mac session' } = {}) {
  const destination = join(run.dir, 'packed-mobile')
  await command('mkdir', ['-p', destination])
  await command('tar', ['-xzf', join(repo, 'dist/symphonai-bundle-0.1.0.tgz'), '-C', destination], { env: fixtureEnv(run.dir) })
  const { startMobile, MobileError } = await import(pathToFileURL(join(destination, 'package/lib/board/mobile/api.js')).href)
  const fingerprint = randomBytes(32).toString('hex')
  const secret = () => randomBytes(32).toString('hex')
  const workspace = { id: 'fixture', title: 'Fixture workspace' }
  const row = (id, title) => ({ id, title, updatedAt: 1, waiting: false, running: false })
  const data = conversation => ({
    subscribe: () => () => {},
    async request({ method, path }) {
      if (method === 'GET') {
        if (path[0] === 'registry') return { workspaces: [{ ...workspace, conversations: [conversation] }] }
        if (path[0] === 'workspaces' && path.length === 1) return { workspaces: [workspace] }
        if (path[0] === 'workspaces' && path[2] === 'conversations') return { conversations: [conversation] }
        if (path[0] === 'decisions') return { decisions: [] }
        if (path[0] === 'conversations' && path.length === 2) return { items: [], running: false }
      }
      throw new MobileError(404, 'Fixture route unavailable.')
    },
  })
  const create = (config, adapter) => {
    // The Board resolves ws relative to the Harness CLI. Use the installed CLI package as its anchor.
    const script = process.argv[1]
    try {
      process.argv[1] = require.resolve('@deepseek-ai/dsh/package.json')
      const listener = startMobile({ port: 0, version: 'fixture', ...config }, adapter)
      run.defer(() => listener.close())
      return listener
    } finally { process.argv[1] = script }
  }
  const macSecret = secret()
  const mac = create({ computer: 'mac', secret: macSecret }, data(row('mac-session', title)))
  const relay = { port: await mac.ready, secret: macSecret }
  let online = true
  const hubSecret = secret()
  const registry = join(run.dir, 'mac-session-registry.json')
  const hub = create({ computer: 'ubuntu', secret: hubSecret, registryFile: registry, mac: () => online ? relay : undefined,
    device: async value => value === fingerprint ? 'fixture' : undefined, enrolled: async () => true },
  data(row('hub-session', 'Fixture Home session')))
  const origin = 'http://127.0.0.1:' + await hub.ready
  return { origin, registry, setOnline(value) { online = !!value }, fetch(path, options) {
    const url = new URL(path, origin)
    if (url.origin !== origin) throw new Error('Use a local fixture route.')
    const headers = new Headers(options?.headers)
    headers.set('X-SymphonAI-Proxy', hubSecret)
    headers.set('X-SymphonAI-Device', fingerprint)
    return fetch(url, { ...options, headers, redirect: 'error' })
  } }
}
