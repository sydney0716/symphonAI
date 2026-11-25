import { execFile, spawn } from 'node:child_process'
import { createHash, createPublicKey, randomBytes, randomUUID, timingSafeEqual, X509Certificate } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { request as httpRequest } from 'node:http'
import { createRequire } from 'node:module'
import { homedir, networkInterfaces } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createInterface } from 'node:readline'
import { connect as connectTLS } from 'node:tls'
import { defaultHomeName } from './home-data.js'
import { HostRunner } from './host-runner.js'

const resources = fileURLToPath(new URL('../', import.meta.url))
const home = resolve(process.env.DSH_HOME || join(homedir(), defaultHomeName))
const state = join(home, 'symphonai')
const runtime = join(resources, 'runtime')
const bin = join(runtime, 'bin')
const metadata = join(state, 'server.json')
const mobilePortFile = join(state, 'mobile-port')
const mobileSecretFile = join(state, 'mobile-proxy')
const mobilePort = async () => Number(await readFile(mobilePortFile, 'utf8'))
const proxySecret = async () => (await readFile(mobileSecretFile, 'utf8')).trim()

const phoneFile = join(state, 'phone.json')
const tokenFile = join(state, 'duckdns.token')
const ca = join(state, 'phone-ca')
const leaves = join(ca, 'devices')
const trustedLeaves = join(ca, 'trusted')
const caddyRoot = join(home, 'caddy')
const caddyVersion = 'v2.11.9'
const duckDnsVersion = 'v0.5.0'
const binary = join(caddyRoot, caddyVersion, 'caddy')
const caddyFile = join(caddyRoot, 'Caddyfile')
const admin = join(caddyRoot, 'admin.sock')
const curlConfig = join(state, 'duckdns.curl')
const testIssuer = process.env.SYMPHONAI_PHONE_FIXTURE === '1'
type Phone = { domain: string; externalPort: number; update: boolean }
type Device = { id: string; name: string; expires: string; addedAt?: string }

async function optional(file: string) {
  return readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
}

function phoneConfig(value: unknown): Phone {
  const { domain, externalPort, update } = (value ?? {}) as Partial<Phone>
  if (typeof domain !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.duckdns\.org$/.test(domain) ||
      typeof externalPort !== 'number' || !Number.isInteger(externalPort) || externalPort < 1024 || externalPort > 65535) {
    throw new Error('Enter a DuckDNS name and a port between 1024 and 65535.')
  }
  return { domain, externalPort, update: update !== false }
}

async function configured() {
  const saved = await optional(phoneFile)
  return saved === undefined ? undefined : phoneConfig(JSON.parse(saved))
}

async function tool(command: string, args: string[], input?: string, extraEnv?: NodeJS.ProcessEnv, includeStderr = false) {
  return new Promise<string>((resolve, reject) => {
    const child = execFile(command, args, { env: { ...process.env, ...extraEnv }, timeout: 130_000 },
      (error, stdout, stderr) => error ? reject(new Error(command.split('/').at(-1) + ' failed.')) : resolve(includeStderr ? stdout + stderr : stdout))
    child.stdin?.on('error', () => {})
    child.stdin?.end(input)
  })
}

const systemctl = (...args: string[]) => tool('/usr/bin/systemctl', ['--user', ...args])
const openssl = (args: string[], input?: string) => tool('/usr/bin/openssl', args, input)
const hashFile = async (file: string) => (await tool('/usr/bin/sha256sum', [file])).split(' ')[0]

async function prepareCaddy() {
  await mkdir(caddyRoot, { recursive: true, mode: 0o700 })
  const checksum = join(caddyRoot, caddyVersion, 'caddy.sha256')
  const recorded = await optional(checksum)
  if (recorded !== undefined) {
    if (recorded.trim().split(/\s+/)[0] !== await hashFile(binary)) throw new Error('Caddy checksum verification failed.')
    return
  }
  const staging = await mkdtemp(join(caddyRoot, '.install-'))
  const file = join(staging, 'caddy')
  try {
    const arch = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'amd64' : undefined
    if (!arch) throw new Error('Unsupported Caddy architecture.')
    const url = new URL('https://caddyserver.com/api/download')
    url.search = new URLSearchParams({ os: 'linux', arch, version: caddyVersion, p: 'github.com/caddy-dns/duckdns@' + duckDnsVersion }).toString()
    await tool('/usr/bin/curl', ['--proto', '=https', '--proto-redir', '=https', '-fsSL', '--max-time', '120', '-o', file, url.href])
    await chmod(file, 0o700)
    const version = (await tool(file, ['version'])).trim().split(/\s+/)[0]
    const modules = (await tool(file, ['list-modules', '--skip-standard', '--versions'])).split('\n')
    if (version !== caddyVersion || !modules.includes('dns.providers.duckdns ' + duckDnsVersion)) throw new Error('The download did not match the pinned Caddy build.')
    await publish(join(staging, 'caddy.sha256'), await hashFile(file) + '  caddy\n')
    await rename(staging, join(caddyRoot, caddyVersion))
  } finally { await rm(staging, { recursive: true, force: true }) }
}

async function devices() {
  const entries = await readdir(leaves).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return []
  })
  return Promise.all(entries.filter(name => /^[0-9a-f-]{36}\.json$/.test(name))
    .map(async name => {
      const device = JSON.parse(await readFile(join(leaves, name), 'utf8')) as Device
      if (device.addedAt) return device
      try {
        const certificate = await optional(join(trustedLeaves, name.replace(/\.json$/, '.pem')))
        if (certificate) return { ...device, addedAt: new X509Certificate(certificate).validFromDate.toISOString() }
      } catch { /* Older metadata remains usable without its certificate date. */ }
      return device
    }))
}

async function prepareCA() {
  await mkdir(leaves, { recursive: true, mode: 0o700 })
  await mkdir(trustedLeaves, { recursive: true, mode: 0o700 })
  if (await optional(join(ca, 'ca.pem'))) return
  const staging = await mkdtemp(join(ca, '.ca-'))
  try {
    await openssl(['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '3650',
      '-subj', '/CN=SymphonAI Device CA', '-keyout', join(staging, 'key'), '-out', join(staging, 'cert')])
    await chmod(join(staging, 'key'), 0o600)
    await rename(join(staging, 'key'), join(ca, 'ca.key'))
    await rename(join(staging, 'cert'), join(ca, 'ca.pem'))
  } finally { await rm(staging, { recursive: true, force: true }) }
}

async function issueDevice(name: string, csr: string, valid: () => boolean) {
  const verification = await tool('/usr/bin/openssl', ['req', '-verify', '-pubkey', '-noout'], csr, { LC_ALL: 'C' }, true)
  const pem = verification.match(/-----BEGIN PUBLIC KEY-----[\s\S]+?-----END PUBLIC KEY-----/)
  if (!pem || !verification.split(/\r?\n/).includes('Certificate request self-signature verify OK')) return
  const key = createPublicKey(pem[0])
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1' || !valid()) return
  const id = randomUUID()
  const directory = await mkdtemp(join(ca, '.issue-'))
  const configuration = join(directory, 'openssl.cnf')
  const subject = name.replace(/[\\/+]/g, character => '\\' + character)
  try {
    await Promise.all([
      publish(join(directory, 'request.pem'), csr),
      publish(join(directory, 'index'), ''),
      publish(join(directory, 'serial'), id.replaceAll('-', '').toUpperCase() + '\n'),
      publish(configuration, `[ca]
default_ca = device
[device]
database = $ENV::SYMPHONAI_CA_STAGE/index
serial = $ENV::SYMPHONAI_CA_STAGE/serial
new_certs_dir = $ENV::SYMPHONAI_CA_STAGE
default_md = sha256
default_days = 365
policy = name
copy_extensions = none
x509_extensions = leaf
[name]
commonName = supplied
[leaf]
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature
extendedKeyUsage = clientAuth
`),
    ])
    const certificate = await tool('/usr/bin/openssl', ['ca', '-batch', '-notext', '-utf8', '-in', join(directory, 'request.pem'), '-subj', '/CN=' + subject,
      '-cert', join(ca, 'ca.pem'), '-keyfile', join(ca, 'ca.key'), '-config', configuration], undefined, { SYMPHONAI_CA_STAGE: directory })
    const leaf = new X509Certificate(certificate)
    const expires = leaf.validToDate.toISOString()
    const addedAt = leaf.validFromDate.toISOString()
    const chain = [await readFile(join(ca, 'ca.pem'), 'utf8')]
    try {
      await publish(join(trustedLeaves, id + '.pem'), certificate)
      await publish(join(leaves, id + '.json'), JSON.stringify({ id, name, expires, addedAt }))
    } catch (error) {
      await forgetDevice(id)
      throw error
    }
    return { id, certificate, chain }
  } finally { await rm(directory, { recursive: true, force: true }) }
}

async function forgetDevice(id: string) {
  await rm(join(trustedLeaves, id + '.pem'), { force: true })
  await rm(join(leaves, id + '.json'), { force: true })
}

function caddySite(authority: string, targetPort: number, origin: string, preview = false, pairing = false) {
  const issuer = testIssuer ? 'issuer internal' : `issuer acme {
      dir https://acme-v02.api.letsencrypt.org/directory
      dns duckdns {env.DUCKDNS_API_TOKEN} {
        override_domain ${origin}
      }
    }`
  const proxy = (matcher = '') => `reverse_proxy ${matcher}127.0.0.1:${targetPort} {
    ${preview ? '' : `header_up X-SymphonAI-Proxy {$SYMPHONAI_PROXY_SECRET}
    header_up X-SymphonAI-Device {http.request.tls.client.fingerprint}
    header_up -X-SymphonAI-Relay-Control
    header_up ${pairing ? 'X-SymphonAI-Pair-Source {remote_host}' : '-X-SymphonAI-Pair-Source'}`}
  }`
  return `https://${authority} {
  ${testIssuer ? 'bind 127.0.0.1' : ''}
  tls {
    ${issuer}
    client_auth {
      mode ${pairing ? 'verify_if_given' : 'require_and_verify'}
      trust_pool file ${JSON.stringify(join(ca, 'ca.pem'))}
      verifier leaf {
        folder ${JSON.stringify(trustedLeaves)}
      }
    }
  }
  ${pairing ? `@pair {
    method POST
    expression {http.request.uri} == "/v1/pair"
  }
  @authenticated expression {tls_client_certificate_der_base64} != ""
  route {
    ${proxy('@pair ')}
    ${proxy('@authenticated ')}
    abort
  }` : proxy()}
}`
}

function renderCaddy(phone: Phone, port: number, previews: number[], pairing = false) {
  return `{
  admin ${JSON.stringify('unix/' + admin + '|0600')}
  auto_https disable_redirects
  skip_install_trust
  servers {
    protocols h1 h2
    strict_sni_host on
  }
}
${caddySite(phone.domain + ':' + phone.externalPort, port, phone.domain, false, pairing)}
${previews.map(target => caddySite(target + '.' + phone.domain + ':' + phone.externalPort, target, phone.domain, true)).join('\n')}
`
}

function hasCertificate(host: string, port: number) {
  return new Promise<boolean>(resolve => {
    const socket = connectTLS({ host: '127.0.0.1', port, servername: host, rejectUnauthorized: false })
    const finish = (ready: boolean) => { socket.destroy(); resolve(ready) }
    socket.once('secureConnect', () => {
      const cert = socket.getPeerX509Certificate()
      finish(!!cert?.checkHost(host) && cert.validToDate.getTime() > Date.now())
    })
    socket.once('error', () => finish(false))
    socket.setTimeout(1500, () => finish(false))
  })
}

let currentPhone: Phone | undefined
let issuing: number | undefined
const readyPorts = new Set<number>()
const publishedPorts = new Set<number>()

export function publicPreviewInfo() {
  return currentPhone && {
    domain: currentPhone.domain, externalPort: currentPhone.externalPort,
    ready: [...readyPorts].filter(port => publishedPorts.has(port)),
  }
}

export function acceptsPublicPreview(port: number, host: string) {
  return !!currentPhone && publishedPorts.has(port) && host === port + '.' + currentPhone.domain + ':' + currentPhone.externalPort
}

export function syncPhonePreviews(ports: number[]) {
  const task = pendingPhone.catch(() => {}).then(async () => {
    const next = await configured()
    if (next?.domain !== currentPhone?.domain || next?.externalPort !== currentPhone?.externalPort) {
      issuing = undefined
      readyPorts.clear()
      publishedPorts.clear()
    }
    currentPhone = next
    if (!next) return
    const hostPort = Number(await readFile(join(state, 'server-port'), 'utf8'))
    const apiPort = await mobilePort()
    const active = new Set(ports.filter(port => Number.isInteger(port) && port > 0 && port <= 65535 &&
      port !== hostPort && port !== apiPort && port !== next.externalPort))
    for (const port of readyPorts) if (!active.has(port)) readyPorts.delete(port)
    if (issuing !== undefined && !active.has(issuing)) issuing = undefined
    if (issuing !== undefined && await hasCertificate(issuing + '.' + next.domain, next.externalPort)) {
      readyPorts.add(issuing)
      issuing = undefined
    }
    if (issuing === undefined && [...active].some(port => !readyPorts.has(port)) &&
        await hasCertificate(next.domain, next.externalPort)) {
      issuing = [...active].find(port => !readyPorts.has(port))
    }
    const sites = [...readyPorts]
    if (issuing !== undefined) sites.push(issuing)
    const previous = await optional(caddyFile)
    // A new Caddy process writes a closed configuration before it listens.
    if (pairing && !previous?.includes('mode verify_if_given')) clearPairing()
    const config = renderCaddy(next, apiPort, sites, !!pairing)
    if (config !== previous) {
      await publish(caddyFile, config)
      try { await systemctl('reload', 'symphonai-caddy.service') }
      catch (error) {
        // A stale route must not keep exposing a port after its launch stops.
        if ([...publishedPorts].some(port => !sites.includes(port))) {
          await systemctl('restart', 'symphonai-caddy.service')
          publishedPorts.clear()
          return
        }
        if (previous !== undefined) await publish(caddyFile, previous)
        throw error
      }
    }
    publishedPorts.clear()
    for (const port of sites) publishedPorts.add(port)
  })
  pendingPhone = task
  return task
}

async function reconcilePhone(phone: Phone) {
  await prepareCaddy()
  await prepareCA()
  const service = join(homedir(), '.config', 'systemd', 'user')
  await mkdir(service, { recursive: true, mode: 0o700 })
  await publish(caddyFile, renderCaddy(phone, await mobilePort(), []))
  const executable = '%h/.symphonai-app/server/current/node %h/.symphonai-app/server/current/server.mjs'
  await publish(join(service, 'symphonai-caddy.service'), `[Unit]
Description=SymphonAI phone access
[Service]
ExecStart=${executable} --run-caddy
ExecReload=${executable} --reload-caddy
Restart=on-failure
[Install]
WantedBy=default.target
`)
  await publish(join(service, 'symphonai-duckdns.service'), `[Unit]
Description=Update SymphonAI DuckDNS address
[Service]
Type=oneshot
ExecStart=/usr/bin/curl --fail --silent --output /dev/null --config %h/.symphonai-app/symphonai/duckdns.curl
`)
  await publish(join(service, 'symphonai-duckdns.timer'), `[Unit]
Description=Update SymphonAI DuckDNS address every five minutes
[Timer]
OnBootSec=1min
OnUnitActiveSec=5min
[Install]
WantedBy=timers.target
`)
  const token = (await readFile(tokenFile, 'utf8')).trim()
  const update = new URL(testIssuer ? 'http://127.0.0.1:18765/update' : 'https://www.duckdns.org/update')
  update.search = new URLSearchParams({ domains: phone.domain.split('.')[0], token, ip: '' }).toString()
  await publish(curlConfig, `url = "${update.href}"\nmax-time = 30\n`)
  await systemctl('daemon-reload')
  await systemctl('enable', 'symphonai-caddy.service')
  await systemctl('restart', 'symphonai-caddy.service')
  if (phone.update) await systemctl('enable', '--now', 'symphonai-duckdns.timer')
  else await systemctl('disable', '--now', 'symphonai-duckdns.timer')
}

async function runCaddy(reload: boolean) {
  await prepareCaddy()
  const token = (await readFile(tokenFile, 'utf8')).trim()
  if (!reload) {
    const phone = await configured()
    if (phone) {
      await publish(caddyFile, renderCaddy(phone, await mobilePort(), []))
    }
  }
  const proxy = await proxySecret()
  const args = [reload ? 'reload' : 'run', '--config', caddyFile, '--adapter', 'caddyfile']
  if (reload) args.push('--address', 'unix/' + admin, '--force')
  const child = spawn(binary, args, { env: { ...process.env, DUCKDNS_API_TOKEN: token, SYMPHONAI_PROXY_SECRET: proxy }, stdio: ['ignore', 'pipe', 'pipe'] })
  const stop = () => { child.kill('SIGTERM') }
  process.once('SIGTERM', stop)
  try {
    for (const stream of [child.stdout, child.stderr]) {
      createInterface({ input: stream }).on('line', line => console.log(line.replaceAll(token, '[redacted]').replaceAll(proxy, '[redacted]').replace(/([?&]token=)[^"&\s]+/gi, '$1[redacted]')))
    }
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', code => code === 0 ? resolve() : reject(new Error('Caddy exited.')))
    })
  } finally { process.off('SIGTERM', stop) }
}

async function phoneStatus() {
  const phone = await configured()
  const addresses = Object.values(networkInterfaces()).flatMap(rows => rows ?? [])
  const lan = addresses.find(row => row.family === 'IPv4' && !row.internal)?.address
  let certificate: string | undefined
  if (phone) {
    if (await hasCertificate(phone.domain, phone.externalPort)) certificate = 'Issued'
    else {
      const lines = await tool('/usr/bin/journalctl', ['--user', '-u', 'symphonai-caddy.service', '-n', '40', '--no-pager', '-o', 'cat']).catch(() => '')
      const problem = lines.split('\n').reverse().find(line => /could not get certificate|"level":"error"|Caddy exited/.test(line))
      if (problem) {
        try {
          const { msg, error } = JSON.parse(problem) as { msg?: string; error?: string }
          certificate = [msg, error].filter(Boolean).join(' · ').slice(0, 700)
        } catch { certificate = problem.slice(0, 700) }
      }
      certificate ||= 'Waiting for Caddy to obtain a certificate.'
    }
  }
  return { ...phone, lan, enabled: !!phone, certificate, pairingId: pairing?.id, devices: await devices() }
}

type Pairing = { id: string; name: string; phone: Phone; digest: Buffer; expires: number; wrong: number; timer: NodeJS.Timeout }
let pairing: Pairing | undefined
let pendingPhone = Promise.resolve<unknown>(undefined)
function serializePhone<T>(operation: () => Promise<T>) {
  const action = pendingPhone.catch(() => {}).then(operation)
  pendingPhone = action.then(() => {}, () => {})
  return action
}

function clearPairing() {
  if (pairing) clearTimeout(pairing.timer)
  pairing = undefined
}

async function writePairingMode(phone: Phone, open: boolean) {
  await publish(caddyFile, renderCaddy(phone, await mobilePort(), [...publishedPorts], open))
}

async function applyPairingMode(phone: Phone, open: boolean) {
  await writePairingMode(phone, open)
  try { await systemctl('reload', 'symphonai-caddy.service') }
  catch (error) {
    if (open) throw error
    // A failed reload must not leave the public listener in pairing mode.
    try { await systemctl('restart', 'symphonai-caddy.service') }
    catch {
      await systemctl('stop', 'symphonai-caddy.service')
      throw error
    }
  }
}

async function closePairing(phone: Phone) {
  clearPairing()
  await applyPairingMode(phone, false)
}

const pairingHandler = Symbol.for('symphonai.mobile.pair')
const pairingDigest = (code: string) => createHash('sha256').update(code).digest()
type PairInput = { code?: unknown; csr?: unknown }

function finishPairing({ code, csr }: PairInput) {
  return serializePhone(async () => {
    const active = pairing
    if (!active) return
    const phone = await configured()
    if (!phone) { await closePairing(active.phone); return }
    if (Date.now() >= active.expires) { await closePairing(phone); return }
    if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(code) || !timingSafeEqual(pairingDigest(code), active.digest)) {
      if (++active.wrong >= 5) await closePairing(phone)
      return
    }
    if (typeof csr !== 'string' || Buffer.byteLength(csr) > 4096 ||
        !/^-----BEGIN CERTIFICATE REQUEST-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE REQUEST-----\s*$/.test(csr)) return
    let consumed = false
    try {
      const device = await issueDevice(active.name, csr, () => {
        if (Date.now() >= active.expires) return false
        clearPairing()
        consumed = true
        return true
      })
      if (!device) return
      try { await applyPairingMode(phone, false) }
      catch (error) {
        await forgetDevice(device.id)
        throw error
      }
      return { certificate: device.certificate, chain: device.chain, address: `https://${phone.domain}:${phone.externalPort}` }
    } catch {
      if (consumed || Date.now() >= active.expires) await closePairing(phone)
    }
  })
}

export function phoneRequest(method: string, value?: Record<string, unknown>) {
  return serializePhone(async () => {
    if (method === 'GET') return phoneStatus()
    const port = Number(await readFile(join(state, 'server-port'), 'utf8'))
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid Harness port.')
    const previous = await configured()
    if (value?.action === 'setup') {
      const phone = phoneConfig(value)
      const previousToken = await optional(tokenFile)
      const token = value.token || previousToken
      if (typeof token !== 'string' || !/^[0-9a-fA-F-]{32,64}$/.test(token.trim())) throw new Error('Enter a valid DuckDNS token.')
      if (phone.externalPort === port || phone.externalPort === await mobilePort()) throw new Error('Choose a port different from the Harness port.')
      if (pairing && previous) await closePairing(previous)
      await publish(tokenFile, token.trim())
      await publish(phoneFile, JSON.stringify(phone))
      try { await reconcilePhone(phone) }
      catch (error) {
        if (previous && previousToken) {
          await publish(tokenFile, previousToken)
          await publish(phoneFile, JSON.stringify(previous))
          await reconcilePhone(previous).catch(() => {})
        } else {
          await systemctl('disable', '--now', 'symphonai-caddy.service', 'symphonai-duckdns.timer').catch(() => {})
          for (const file of [phoneFile, tokenFile, curlConfig]) await rm(file, { force: true })
        }
        throw error
      }
      return {}
    }
    if (!previous) throw new Error('Enable phone access first.')
    if (value?.action === 'disable') {
      if (pairing) await closePairing(previous)
      await systemctl('disable', '--now', 'symphonai-caddy.service', 'symphonai-duckdns.timer')
      await systemctl('stop', 'symphonai-duckdns.service').catch(() => {})
      for (const file of [phoneFile, tokenFile, curlConfig]) await rm(file, { force: true })
      return {}
    }
    if (value?.action === 'add') {
      const name = typeof value.name === 'string' ? value.name.trim() : ''
      if (!name || [...name].length > 64 || /\p{Cc}/u.test(name)) throw new Error('Enter a device name.')
      if (pairing) throw new Error('Cancel the current pairing code first.')
      const id = randomUUID()
      const code = randomBytes(16).toString('base64url')
      const expires = Date.now() + 5 * 60_000
      const timer = setTimeout(() => {
        void serializePhone(async () => {
          if (pairing?.id === id) await closePairing(previous)
        }).catch(() => {})
      }, expires - Date.now()).unref()
      pairing = { id, name, phone: previous, digest: pairingDigest(code), expires, wrong: 0, timer }
      // Both the Board plugin and this route run in the Ubuntu Harness process.
      Object.assign(globalThis, { [pairingHandler]: finishPairing })
      try { await applyPairingMode(previous, true) }
      catch (error) { await closePairing(previous); throw error }
      return { id, code, expires, address: `https://${previous.domain}:${previous.externalPort}` }
    }
    if (value?.action === 'cancel') {
      if (pairing?.id === value.id) await closePairing(previous)
      return {}
    }
    if (value?.action === 'remove' && typeof value.id === 'string' && /^[a-f0-9-]{36}$/.test(value.id)) {
      await forgetDevice(value.id)
      if (pairing) {
        await writePairingMode(previous, false)
        clearPairing()
      }
      // Restart drops existing connections and session tickets as well as the removed leaf.
      await systemctl('restart', 'symphonai-caddy.service')
      return {}
    }
    throw new Error('Invalid phone access action.')
  })
}


export const referenceName = /^[A-Za-z_][A-Za-z0-9_]*$/
type CredentialRefs = Record<string, string>

function credentialPackages(anchor: string) {
  const cli = createRequire(createRequire(anchor).resolve('@deepseek-ai/dsh/package.json'))
  const base = createRequire(cli.resolve('@deepseek-ai/dsh-base/package.json'))
  return createRequire(base.resolve('@deepseek-ai/dsh-credentials-local/package.json'))
}

function referenceMap(value: unknown): CredentialRefs {
  if (typeof value !== 'object' || value === null || Array.isArray(value) ||
      Object.entries(value).some(([name, entry]) => !referenceName.test(name) || typeof entry !== 'string' || !entry.length)) {
    throw new Error('Invalid credential references.')
  }
  return value as CredentialRefs
}

export function credentialDocument(anchor: string, text: string) {
  const { isMap, parseDocument } = credentialPackages(anchor)('yaml') as {
    isMap(value: unknown): boolean
    parseDocument(text: string, options: object): {
      errors: unknown[]
      toJS(options: object): unknown
      get(key: string, keepScalar?: boolean): unknown
      createNode(value: unknown): { comment?: string; commentBefore?: string }
      set(key: string, value: unknown): void
      setIn(path: string[], value: string): void
      toString(options: object): string
    }
  }
  const doc = parseDocument(text, { prettyErrors: false, uniqueKeys: true })
  if (doc.errors.length) throw new Error('Invalid credential document.')
  const root = doc.toJS({ maxAliasCount: 100 }) ?? {}
  if (typeof root !== 'object' || root === null || Array.isArray(root) ||
      (Object.keys(root).length > 0 && (!('version' in root) || root.version !== 1))) {
    throw new Error('Invalid credential document.')
  }
  const refs = 'refs' in root && root.refs != null ? referenceMap(root.refs) : {}
  return { doc, refs, refsMap: isMap(doc.get('refs', true)) }
}

const credentialFile = join(home, '.credentials.yaml')
export const ubuntuCredentialError = 'Ubuntu’s credential file could not be parsed. No API keys were written.'
const anchor = join(runtime, 'package.json')

async function ubuntuCredentials() {
  try { return credentialDocument(anchor, (await optional(credentialFile)) ?? '') }
  catch { throw new Error(ubuntuCredentialError) }
}

async function mergeCredentials(incoming: CredentialRefs, allowed: string[]) {
  const { withFileLock, writeFileAtomic } = credentialPackages(anchor)('@deepseek-ai/dsh-atomic-write') as {
    withFileLock<T>(file: string, action: () => Promise<T>, options: { waitMs: number }): Promise<T>
    writeFileAtomic(file: string, content: string, options: { mode: number; dirMode: number }): Promise<void>
  }
  return withFileLock(credentialFile, async () => {
    const { doc, refs, refsMap } = await ubuntuCredentials()
    let hasRefsMap = refsMap
    const overwrite = new Set(allowed)
    const result = { added: [] as string[], replaced: [] as string[], skipped: [] as string[] }
    for (const [name, value] of Object.entries(incoming)) {
      const existing = Object.hasOwn(refs, name)
      if (existing && !overwrite.has(name)) {
        result.skipped.push(name)
        continue
      }
      if (doc.get('version') === undefined) doc.set('version', 1)
      if (!hasRefsMap) {
        const old = doc.get('refs', true) as { comment?: string; commentBefore?: string } | undefined
        const next = doc.createNode(refs)
        if (old?.comment) next.comment = old.comment
        if (old?.commentBefore) next.commentBefore = old.commentBefore
        doc.set('refs', next)
        hasRefsMap = true
      }
      doc.setIn(['refs', name], value)
      const changed = existing ? result.replaced : result.added
      changed.push(name)
    }
    if (result.added.length || result.replaced.length) {
      await writeFileAtomic(credentialFile, doc.toString({ lineWidth: 0 }), { mode: 0o600, dirMode: 0o700 })
    }
    return result
  }, { waitMs: 10_000 })
}

async function readCredentialInput() {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of process.stdin) {
    bytes += chunk.length
    if (bytes > 4 * 1024 * 1024) throw new Error('Credential transfer is too large.')
    chunks.push(chunk)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as { rows?: unknown; refs?: unknown; replace?: unknown } }
  catch { throw new Error('Invalid credential transfer.') }
}

async function credentialCommand(command: string) {
  try {
    if (command === '--credential-names') {
      const { refs } = await ubuntuCredentials()
      console.log(JSON.stringify({ names: Object.keys(refs) }))
      return
    }
    const input = await readCredentialInput()
    const refs = referenceMap(input.refs ?? {})
    if (command === '--import-install-state') {
      if (Array.isArray(input.rows) && input.rows.length) {
        await publish(join(state, '.incoming-model-rows.json'), JSON.stringify(input.rows))
      }
      if (Object.keys(refs).length) await mergeCredentials(refs, [])
      return
    }
    if (!Array.isArray(input.replace) || input.replace.some(name => typeof name !== 'string' || !referenceName.test(name))) {
      throw new Error('Invalid credential transfer.')
    }
    console.log(JSON.stringify(await mergeCredentials(refs, input.replace as string[])))
  } catch (error) {
    const message = error instanceof Error && error.message === ubuntuCredentialError ? ubuntuCredentialError : 'Could not copy API keys to Ubuntu.'
    console.log(JSON.stringify({ error: message }))
  }
}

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

async function closeAbandonedPairing() {
  if (!(await optional(caddyFile))?.includes('mode verify_if_given')) return
  const phone = await configured()
  if (phone) await applyPairingMode(phone, false)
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
  const savedMobile = await optional(mobilePortFile)
  let apiPort = savedMobile === undefined ? await freePort() : Number(savedMobile)
  const phone = await configured()
  while (savedMobile === undefined && (apiPort === port || apiPort === phone?.externalPort)) apiPort = await freePort()
  if (!Number.isInteger(apiPort) || apiPort < 1024 || apiPort > 65535 || apiPort === port || apiPort === phone?.externalPort) {
    throw new Error('The saved mobile port is invalid.')
  }
  if (savedMobile === undefined) await publish(mobilePortFile, String(apiPort) + '\n')
  if (await optional(mobileSecretFile) === undefined) await publish(mobileSecretFile, randomBytes(32).toString('hex') + '\n')
  const secret = await proxySecret()
  if (!/^[a-f0-9]{64}$/.test(secret)) throw new Error('The mobile proxy secret is invalid.')
  await closeAbandonedPairing()
  process.env.SYMPHONAI_MOBILE = JSON.stringify({ computer: 'ubuntu', port: apiPort, version, secretFile: mobileSecretFile, deviceRoot: ca, phoneFile })
  const runner = new HostRunner({
    home, userHome: homedir(), bin, node: join(resources, 'node'), cli: join(bin, 'dsh'),
    anchor: join(runtime, 'package.json'), archive: join(resources, 'symphonai-bundle-0.1.0.tgz'),
    plugin: pathToFileURL(join(resources, 'lib', 'preview-route.js')).href, port, log: line => console.log(line),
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
    await closeAbandonedPairing().catch(() => console.error('Could not close the phone pairing listener.'))
    await rm(metadata, { force: true })
  }
}

// The SSH channel supplies one bounded registration and remains open for its lease.
async function relayMac() {
  try { await leaseMac() }
  finally { process.stdin.destroy(); process.stdout.write('closed\n') }
}

async function leaseMac() {
  let line = ''
  const command = await new Promise<string>((resolve, reject) => {
    const input = process.stdin.setEncoding('utf8')
    function read(chunk: string) {
      line += chunk
      if (line.length > 512) reject(new Error('Invalid Mac relay.'))
      if (line.includes('\n')) { input.off('data', read); resolve(line.split('\n')[0]) }
    }
    input.on('data', read)
    input.once('end', () => reject(new Error('Mac relay closed.')))
  })
  const body = Buffer.from(command)
  const targetPort = await mobilePort()
  const secret = await proxySecret()
  if (process.stdin.readableEnded) return
  await new Promise<void>((resolve, reject) => {
    const request = httpRequest({ hostname: '127.0.0.1', port: targetPort, path: '/relay', method: 'POST',
      headers: { 'X-SymphonAI-Relay-Control': secret, 'Content-Type': 'application/json', 'Content-Length': body.length } }, response => {
      if (response.statusCode !== 200) { response.resume(); reject(new Error('Mac relay refused.')); return }
      response.on('data', () => { process.stdout.write('ready\n') })
      response.once('end', resolve)
      response.once('error', reject)
      process.stdout.write('ready\n')
    })
    const end = () => { resolve(); request.destroy() }
    process.stdin.once('end', end)
    request.once('error', reject)
    request.once('close', () => process.stdin.off('end', end))
    request.end(body)
  })
}

const entry = basename(process.argv[1] ?? '')
if (entry === 'server.mjs' || entry === 'server.js') {
  const command = process.argv[2] ?? ''
  const credentialCommands = ['--credential-names', '--merge-credentials', '--import-install-state']
  const task = command === '--mobile-relay' ? relayMac()
    : credentialCommands.includes(command) ? credentialCommand(command)
    : process.argv.includes('--run-caddy') ? runCaddy(false)
    : process.argv.includes('--reload-caddy') ? runCaddy(true)
    : process.argv.includes('--prepare-caddy') ? prepareCaddy() : run()
  void task.catch(error => {
    // Never render startup URLs or arbitrary nested errors here.
    const message = error instanceof Error ? error.message : 'Unknown startup failure.'
    console.error('SymphonAI server: ' + message.replace(/https?:\/\/\S+/g, '[address masked]'))
    process.exitCode = 1
  })
}
