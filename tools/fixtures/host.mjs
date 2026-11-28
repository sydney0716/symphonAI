import { mkdir, readFile, writeFile, access } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { command, fixtureEnv, repo, track, wait } from './scope.mjs'

const worker = fileURLToPath(new URL('./host-worker.mjs', import.meta.url))
export const preload = fileURLToPath(new URL('./network.mjs', import.meta.url))

export async function prepareHost(dir, { role = 'mac', model = false, sessions = [], providerOrigin, script } = {}) {
  if (!['mac', 'ubuntu'].includes(role)) throw new Error('Fixture host role must be mac or ubuntu.')
  if (!Array.isArray(sessions) || sessions.some(session => typeof session !== 'string' || !session.trim())) throw new Error('Fixture sessions need nonempty labels.')
  const dsh = join(dir, 'dsh')
  await mkdir(dsh, { recursive: true, mode: 0o700 })
  const rows = [{ id: 'session-title-llm', disabled: true },
    ...(model ? [{ id: 'agent-default-model', config: { provider: 'xai', model: 'grok-4.7' } }] : []),
    { insert: [{ id: 'symphonai-fixture', name: new URL('./seed.mjs', import.meta.url).href,
      config: { project: join(dir, 'project'), role, model, sessions, script } }] }]
  await writeFile(join(dsh, 'cordis.patch.yml'), JSON.stringify(rows), { mode: 0o600 })
  const mobileSecret = join(dir, 'mobile-secret')
  await writeFile(mobileSecret, randomBytes(32).toString('hex'), { mode: 0o600 })
  const env = fixtureEnv(dir, {
    DSH_HOME: dsh, NODE_OPTIONS: '--import=' + JSON.stringify(preload),
    SYMPHONAI_MOBILE: JSON.stringify({ computer: role, port: 0, version: 'fixture', secretFile: mobileSecret }),
    ...(providerOrigin ? { SYMPHONAI_FIXTURE_PROVIDERS: providerOrigin } : {}),
  })
  return { dir, dsh, env, role, model, sessions }
}

export async function credentialCommand(target, option, input) {
  const result = await command(process.execPath, [join(repo, 'apps/shell/lib/server.js'), option], {
    env: { ...target.env, SYMPHONAI_CREDENTIAL_ANCHOR: join(repo, 'package.json') },
    input: input === undefined ? undefined : JSON.stringify(input),
  })
  const reply = JSON.parse(String(result))
  if (reply.error) throw new Error('Fixture credential command failed.')
  return reply
}

export async function host(run, options = {}) {
  await Promise.all([access(join(repo, 'apps/shell/lib/harness.js')), access(join(repo, 'dist/symphonai-bundle-0.1.0.tgz'))])
    .catch(() => { throw new Error('Build the shell and packed bundle before starting a fixture host.') })
  const dir = options.dir ?? join(run.dir, 'host')
  const target = await prepareHost(dir, options)
  if (options.refs) await credentialCommand(target, '--merge-credentials', { refs: options.refs, replace: [] })
  const config = join(dir, 'host.json')
  await writeFile(config, JSON.stringify({ root: repo, dir }), { mode: 0o600 })
  const task = track(run, process.execPath, [worker, config], { env: target.env, stdio: ['ignore', 'ignore', 'pipe'] })
  let failure = ''
  task.proc.stderr.on('data', data => { failure = (failure + data).slice(-2000) })
  const ready = await wait(async () => JSON.parse(await readFile(join(dir, 'ready.json'), 'utf8')),
    'Harness did not start with the packed fixture bundle.', 75_000, task).catch(async error => {
    const log = await readFile(join(dir, 'Library/Logs/SymphonAI/host.log'), 'utf8').catch(() => '')
    const detail = log.split('\n').find(line => /ERR_PNPM_[A-Z_]+|Unable to start/.test(line))
    throw new Error([error.message, failure.trim(), detail].filter(Boolean).join(' '))
  })
  return { ...target, ...ready, origin: new URL(ready.url).origin, closed: task.closed,
    async stop() { task.proc.kill('SIGTERM'); await task.closed },
    fetch(path, init) {
      const url = new URL(path, ready.url)
      if (url.origin !== new URL(ready.url).origin) throw new Error('Use a local fixture route.')
      const headers = new Headers(init?.headers)
      headers.set('Cookie', ready.cookie)
      return fetch(url, { ...init, headers, redirect: 'error' })
    } }
}
