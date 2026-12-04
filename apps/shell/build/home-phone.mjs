import { execFile, execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

async function savedHome() {
  const file = join(homedir(), 'Library', 'Application Support', 'SymphonAI', 'computers.json')
  const settings = await readFile(file, 'utf8').then(JSON.parse).catch(() => undefined)
  const host = settings?.defaultId
  if (typeof host !== 'string' || host === 'local' || !Array.isArray(settings.hosts) ||
      !settings.hosts.some(entry => entry?.id === host) || !/^(?:[A-Za-z0-9_.-]+@)?[A-Za-z0-9_][A-Za-z0-9_.:-]*$/.test(host)) {
    throw new Error('Choose Ubuntu as Home in SymphonAI first.')
  }
  return host
}

function homeCommand(host, command, input) {
  const config = process.env.SYMPHONAI_SSH_CONFIG
  const remote = `sh -c '
home="$HOME/.symphonai-app"
root="$home/server/current"
test -x "$root/node" && grep -Fq -- "$1" "$root/lib/server.js" || exit 78
DSH_HOME="$home" "$root/node" "$root/server.mjs" "$1"
' sh '${command}'`
  return new Promise((resolve, reject) => {
    const child = execFile('/usr/bin/ssh', [
      ...(config ? ['-F', config] : []), '-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=12', '--', host, remote,
    ], { timeout: 600_000, maxBuffer: 32 * 1024 }, (error, stdout) => {
      if (error && (error.code === 255 || error.code === 'ENOENT')) reject(new Error('Home is not reachable.'))
      else if (error?.code === 78) reject(new Error('Update SymphonAI on Home first.'))
      else resolve({ ok: !error, output: stdout.trim() })
    })
    child.stdin?.on('error', () => {})
    child.stdin?.end(input)
  })
}

async function pushKey(args) {
  if (args.length !== 1 || args[0].startsWith('--') && args[0] !== '--remove')
    throw new Error('Run pnpm run push-key <file> or pnpm run push-key --remove.')
  const remove = args[0] === '--remove'
  const input = remove ? undefined : await readFile(args[0]).catch(() => { throw new Error('Could not read the key file.') })
  const result = await homeCommand(await savedHome(), remove ? '--remove-push-key' : '--set-push-key', input)
  const success = remove ? 'Push key removed.' : 'Push key set.'
  if (result.ok && result.output === success) console.log(success)
  else if (result.output === 'Not a Firebase service-account key.') throw new Error(result.output)
  else throw new Error(remove ? 'Could not remove the push key on Home.' : 'Could not set the push key on Home.')
}

async function phoneAccess(args) {
  if (args.length > 1 || args.length === 1 && !['--check', '--off'].includes(args[0])) {
    throw new Error('Run pnpm run phone-access, pnpm run phone-access --check, or pnpm run phone-access --off.')
  }
  const host = await savedHome()
  const call = async (action, fields) => {
    const result = await homeCommand(host, '--phone-access', JSON.stringify({ action, ...fields }))
    const reply = JSON.parse(result.output || '{}')
    if (typeof reply.error === 'string') throw new Error(reply.error)
    if (!result.ok) throw new Error('Could not update phone access on Home.')
    return reply
  }
  if (args[0] === '--off') {
    await call('disable')
    console.log('Phone access is off.')
    return
  }
  if (args[0] === '--check') {
    const { reachable, problem, routerPort } = await call('check')
    if (reachable) console.log('Phone access is reachable.')
    else {
      const router = routerPort ? ` Forward router port ${routerPort} to Ubuntu on the same port.` : ''
      throw new Error((problem || 'Public check failed.') + router)
    }
    return
  }

  const saved = await call('settings')
  const terminal = process.stdin.isTTY
  const lines = createInterface({ input: process.stdin, terminal: false })
  const answers = lines[Symbol.asyncIterator]()
  const ask = async (label, fallback, hidden = false) => {
    const echo = hidden && terminal ? execFileSync('/bin/stty', ['-g'], { stdio: [0, 'pipe', 'ignore'], encoding: 'utf8' }).trim() : undefined
    const restore = () => {
      if (echo) execFileSync('/bin/stty', [echo], { stdio: [0, 'ignore', 'ignore'] })
    }
    const interrupt = () => { restore(); process.exit(130) }
    if (echo) {
      process.once('SIGINT', interrupt)
      process.once('SIGTERM', interrupt)
      execFileSync('/bin/stty', ['-echo'], { stdio: [0, 'ignore', 'ignore'] })
    }
    try {
      process.stdout.write(label + (fallback ? ' [' + fallback + ']' : '') + (terminal ? ' ' : '\n'))
      const answer = await answers.next()
      if (answer.done) throw new Error('Phone access setup cancelled.')
      return answer.value.trim() || fallback || ''
    } finally {
      if (echo) {
        restore()
        process.removeListener('SIGINT', interrupt)
        process.removeListener('SIGTERM', interrupt)
        console.log()
      }
    }
  }

  try {
    const addressKind = (await ask('Address provider (DuckDNS or Cloudflare)', saved.addressKind ?? 'duckdns')).toLowerCase()
    if (!['duckdns', 'cloudflare'].includes(addressKind)) throw new Error('Choose DuckDNS or Cloudflare.')
    const sameProvider = saved.addressKind === addressKind
    let domain = (await ask(addressKind === 'duckdns' ? 'DuckDNS name' : 'Cloudflare domain or subdomain',
      sameProvider ? saved.domain : undefined)).toLowerCase()
    if (addressKind === 'duckdns' && /^[a-z0-9-]+$/.test(domain)) domain += '.duckdns.org'
    const token = await ask(addressKind === 'duckdns' ? 'DuckDNS token' : 'Cloudflare token with Zone Read and DNS Edit', undefined, true)
    const route = (await ask('Route (direct or relay)', saved.route ?? 'direct')).toLowerCase()
    if (!['direct', 'relay'].includes(route)) throw new Error('Choose direct or relay.')
    const relayHost = route === 'relay' ? (await ask('Relay server address', saved.relayHost)).toLowerCase() : undefined
    const sshUser = route === 'relay' ? await ask('Relay SSH user', saved.sshUser) : undefined
    const externalPort = Number(await ask('Port', String(saved.externalPort ?? 8443)))
    if (route === 'relay') {
      const { publicKey } = await call('relay-key')
      console.log(publicKey)
      await ask('Add the key to the relay’s authorized_keys, set GatewayPorts clientspecified, and press Return to check the relay')
    }
    const { address } = await call('setup', { addressKind, domain, token, route, relayHost, sshUser, externalPort })
    console.log(address)
    console.log('Phone access is on.')
  } finally { lines.close() }
}

try {
  const [command, ...args] = process.argv.slice(2)
  if (command === 'push-key') await pushKey(args)
  else await phoneAccess(args)
} catch (error) {
  console.error(error instanceof SyntaxError ? 'Home returned an invalid phone command result.' : error.message)
  process.exitCode = 1
}
