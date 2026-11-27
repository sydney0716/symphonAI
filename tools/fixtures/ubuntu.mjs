import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { command, fixtureEnv, requireSpace, wait } from './scope.mjs'

const image = 'symphonai-fixture-ubuntu:24.04'
const label = 'org.symphonai.fixture=' + process.getuid()
const context = fileURLToPath(new URL('./ubuntu', import.meta.url))
const marker = join(process.platform === 'darwin' ? '/private/tmp' : '/tmp', 'symphonai-fixtures-' + process.getuid(), 'docker.json')
const docker = async (args, timeout = 30_000) => String(await command('docker', args, { timeout })).trim()
const engine = (name, args, timeout) => docker(['--context', name, ...args], timeout)
const lines = value => value.split('\n').filter(Boolean)
const record = async () => {
  const text = await readFile(marker, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  return text ? JSON.parse(text) : {}
}

async function obtainImage(host) {
  const existing = await engine(host, ['image', 'inspect', '--format', '{{index .Config.Labels "org.symphonai.fixture"}}', image]).catch(() => undefined)
  if (existing === String(process.getuid())) return
  if (existing !== undefined) throw new Error('The fixture image tag is already in use.')
  const builder = 'symphonai-fixture-' + process.getuid() + '-' + randomUUID().slice(0, 8)
  const state = await record()
  if (Object.hasOwn(state, host) && state[host]) throw new Error('Clean the previous fixture builder before rebuilding.')
  await writeFile(marker, JSON.stringify({ ...state, [host]: builder }), { mode: 0o600 })
  try {
    await engine(host, ['buildx', 'create', '--name', builder, '--driver', 'docker-container'])
    await engine(host, ['buildx', 'build', '--builder', builder, '--load', '--label', label, '--tag', image, context], 900_000)
  } finally {
    const inventory = await engine(host, ['buildx', 'ls', '--format', '{{.Name}}'])
    if (lines(inventory).includes(builder)) await engine(host, ['buildx', 'rm', builder], 120_000)
    await writeFile(marker, JSON.stringify({ ...await record(), [host]: null }), { mode: 0o600 })
  }
}

export async function ubuntu(run, { relay = false } = {}) {
  await requireSpace()
  const host = await docker(['context', 'show'])
  const env = fixtureEnv(run.dir)
  await mkdir(dirname(marker), { recursive: true, mode: 0o700 })
  // An engine is recorded before any image, builder or container is created.
  const state = await record()
  if (!Object.hasOwn(state, host)) await writeFile(marker, JSON.stringify({ ...state, [host]: null }), { mode: 0o600 })
  await obtainImage(host)

  const identity = join(run.dir, 'identity')
  await command('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', identity], { env })
  const prefix = 'symphonai-fixture-' + randomUUID().slice(0, 12)
  const network = await engine(host, ['network', 'create', '--label', label, prefix])
  run.defer(() => engine(host, ['network', 'rm', network]))
  async function machine(role) {
    const name = prefix + '-' + role
    run.defer(async () => {
      if (lines(await engine(host, ['ps', '-a', '--filter', 'label=' + label, '--format', '{{.Names}}'])).includes(name)) {
        await engine(host, ['rm', '-f', name])
      }
    })
    await engine(host, ['run', '-d', '--name', name, '--label', label, '--hostname', role, '--network', network,
      '--privileged', '--cgroupns=private', '--tmpfs', '/run', '--tmpfs', '/run/lock', '--tmpfs', '/tmp',
      '--mount', 'type=bind,src=' + identity + '.pub,dst=/run/fixture-authorized.pub,readonly',
      '-p', '127.0.0.1::22', '-p', '127.0.0.1::8443', image])
    const mapped = async port => Number((await engine(host, ['port', name, port + '/tcp'])).split(':').at(-1))
    const sshPort = await mapped(22)
    const httpsPort = await mapped(8443)
    const issuer = join(run.dir, role + '-issuer.crt')
    const ssh = (...args) => command('ssh', [
      '-F', '/dev/null', '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none',
      '-o', 'ConnectTimeout=2', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'GlobalKnownHostsFile=/dev/null',
      '-o', 'UserKnownHostsFile=' + join(run.dir, 'known_hosts'), '-i', identity, '-p', String(sshPort), 'fixture@127.0.0.1', ...args,
    ], { env })
    await wait(async () => String(await ssh('true')) === '', 'Fixture SSH did not start.', 45_000)
    await wait(async () => {
      await engine(host, ['cp', name + ':/var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt', issuer])
      return true
    }, 'Fixture Caddy did not create its issuer.', 45_000)
    return { name, sshPort, httpsPort, issuer, identity, ssh, exec: (...args) => engine(host, ['exec', name, ...args]) }
  }
  return { host: await machine('ubuntu'), relay: relay ? await machine('relay') : undefined }
}

export async function cleanDocker() {
  const state = await record()
  for (const [host, builder] of Object.entries(state)) {
    const containers = lines(await engine(host, ['ps', '-aq', '--filter', 'label=' + label]))
    if (containers.length) await engine(host, ['rm', '-f', ...containers])
    const networks = lines(await engine(host, ['network', 'ls', '-q', '--filter', 'label=' + label]))
    if (networks.length) await engine(host, ['network', 'rm', ...networks])
    const images = lines(await engine(host, ['image', 'ls', '--filter', 'label=' + label, '--format', '{{.Repository}}:{{.Tag}}']))
    if (images.includes(image)) await engine(host, ['image', 'rm', image])
    if (builder) {
      const builders = await engine(host, ['buildx', 'ls', '--format', '{{.Name}}'])
      if (lines(builders).includes(builder)) await engine(host, ['buildx', 'rm', builder], 120_000)
    }
  }
  await rm(marker, { force: true })
}
