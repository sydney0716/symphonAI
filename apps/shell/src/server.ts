import { execFile, spawn } from 'node:child_process'
import { createHash, createPublicKey, randomBytes, randomUUID, timingSafeEqual, X509Certificate } from 'node:crypto'
import { resolve4, resolve6 } from 'node:dns/promises'
import { access, chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { connect, createServer, isIPv4 } from 'node:net'
import { request as httpRequest } from 'node:http'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createInterface } from 'node:readline'
import { connect as connectTLS } from 'node:tls'
import { defaultHomeName } from './home-data.js'
import { createHomePush, invalidPushKey } from './home-push.js'
import { HostRunner } from './host-runner.js'

const resources = fileURLToPath(new URL('../', import.meta.url))
const home = resolve(process.env.DSH_HOME || join(homedir(), defaultHomeName))
const state = join(home, 'symphonai')
export const homePush = createHomePush(state, publish)
const runtime = join(resources, 'runtime')
const bin = join(runtime, 'bin')
const metadata = join(state, 'server.json')
const mobilePortFile = join(state, 'mobile-port')
const mobileSecretFile = join(state, 'mobile-proxy')
const mobilePort = async () => Number(await readFile(mobilePortFile, 'utf8'))
const proxySecret = async () => (await readFile(mobileSecretFile, 'utf8')).trim()

const phoneFile = join(state, 'phone.json')
const lastPhoneFile = join(state, 'phone-last.json')
const tokenFile = (kind: Phone['addressKind']) => join(state, kind + '.token')
const relayKey = join(state, 'phone-relay')
const relayKnownHosts = join(state, 'phone-relay-known-hosts')
const ca = join(state, 'phone-ca')
const leaves = join(ca, 'devices')
const trustedLeaves = join(ca, 'trusted')
const caddyRoot = join(home, 'caddy')
const caddyVersion = 'v2.11.9'
const duckDnsVersion = 'v0.5.0'
const cloudflareVersion = 'v0.2.4'
const caddyBuild = join(caddyRoot, caddyVersion + '-duckdns-' + duckDnsVersion + '-cloudflare-' + cloudflareVersion)
const binary = join(caddyBuild, 'caddy')
const caddyFile = join(caddyRoot, 'Caddyfile')
const admin = join(caddyRoot, 'admin.sock')
const curlConfig = join(state, 'duckdns.curl')
const testIssuer = process.env.SYMPHONAI_PHONE_FIXTURE === '1'
type Relay = { relayHost: string; sshUser: string }
type Phone = { domain: string; externalPort: number; update: boolean; addressKind: 'duckdns' | 'cloudflare' } &
  ({ route: 'direct' } | ({ route: 'relay' } & Relay))
type Device = { id: string; name: string; expires: string; addedAt?: string }

async function optional(file: string) {
  return readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
}

function domainName(value: string) {
  return value.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(value)
}

function relayConfig({ relayHost, sshUser, externalPort }: Record<string, unknown>) {
  if (typeof relayHost !== 'string' || !(domainName(relayHost) || isIPv4(relayHost)) ||
      typeof sshUser !== 'string' || !/^[a-z_][a-z0-9_-]{0,31}$/i.test(sshUser)) {
    throw new Error('Enter a relay hostname or IPv4 address and an SSH user.')
  }
  return { relayHost, sshUser, externalPort: phonePort(externalPort) }
}

function phonePort(value: unknown) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1024 || value > 65535) {
    throw new Error('Enter a port between 1024 and 65535.')
  }
  return value
}

function phoneConfig(value: unknown): Phone {
  const settings = (value ?? {}) as Record<string, unknown>
  const { domain, externalPort, update, addressKind = 'duckdns', route = 'direct' } = settings
  if (typeof domain !== 'string' || !domainName(domain) ||
      (addressKind === 'duckdns' && !/^[^.]+\.duckdns\.org$/.test(domain))) {
    throw new Error(addressKind === 'duckdns' ? 'Enter a DuckDNS name.' : 'Enter a Cloudflare domain or subdomain.')
  }
  if (addressKind !== 'duckdns' && addressKind !== 'cloudflare') throw new Error('Choose an address provider.')
  const base = { domain, externalPort: phonePort(externalPort), update: update !== false, addressKind } satisfies Omit<Phone, 'route'>
  if (route === 'direct') return { ...base, route }
  if (route === 'relay') return { ...base, route, ...relayConfig(settings) }
  throw new Error('Choose a connection route.')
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
  const checksum = join(caddyBuild, 'caddy.sha256')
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
    url.search = new URLSearchParams({ os: 'linux', arch, version: caddyVersion }).toString()
    url.searchParams.append('p', 'github.com/caddy-dns/duckdns@' + duckDnsVersion)
    url.searchParams.append('p', 'github.com/caddy-dns/cloudflare@' + cloudflareVersion)
    await tool('/usr/bin/curl', ['--proto', '=https', '--proto-redir', '=https', '-fsSL', '--max-time', '120', '-o', file, url.href])
    await chmod(file, 0o700)
    const version = (await tool(file, ['version'])).trim().split(/\s+/)[0]
    const modules = (await tool(file, ['list-modules', '--skip-standard', '--versions'])).split('\n')
    if (version !== caddyVersion || !modules.includes('dns.providers.duckdns ' + duckDnsVersion) ||
        !modules.includes('dns.providers.cloudflare ' + cloudflareVersion)) throw new Error('The download did not match the pinned Caddy build.')
    await publish(join(staging, 'caddy.sha256'), await hashFile(file) + '  caddy\n')
    await rename(staging, caddyBuild)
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
  const certificate = await optional(join(trustedLeaves, id + '.pem'))
  await rm(join(trustedLeaves, id + '.pem'), { force: true })
  await rm(join(leaves, id + '.json'), { force: true })
  if (certificate) await homePush.removeDevice(new X509Certificate(certificate).fingerprint256.replaceAll(':', '').toLowerCase())
}

function caddySite(authority: string, targetPort: number, phone: Phone, preview = false, pairing = false) {
  const dns = phone.addressKind === 'cloudflare' ? 'dns cloudflare {env.CLOUDFLARE_API_TOKEN}' : `dns duckdns {env.DUCKDNS_API_TOKEN} {
        override_domain ${phone.domain}
      }`
  const issuer = testIssuer ? 'issuer internal' : `issuer acme {
      dir https://acme-v02.api.letsencrypt.org/directory
      ${dns}
    }`
  const proxy = (matcher = '') => `reverse_proxy ${matcher}127.0.0.1:${targetPort} {
    ${preview ? '' : `header_up X-SymphonAI-Proxy {$SYMPHONAI_PROXY_SECRET}
    header_up X-SymphonAI-Device {http.request.tls.client.fingerprint}
    header_up -X-SymphonAI-Relay-Control
    header_up ${pairing ? 'X-SymphonAI-Pair-Source {remote_host}' : '-X-SymphonAI-Pair-Source'}`}
  }`
  return `https://${authority} {
  ${testIssuer || phone.route === 'relay' ? 'bind 127.0.0.1' : ''}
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
${caddySite(phone.domain + ':' + phone.externalPort, port, phone, false, pairing)}
${previews.map(target => caddySite(target + '.' + phone.domain + ':' + phone.externalPort, target, phone, true)).join('\n')}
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

const dnsService = 'symphonai-phone-dns.service'
const dnsTimer = 'symphonai-phone-dns.timer'
const relayService = 'symphonai-phone-relay.service'
const phoneUnits = join(homedir(), '.config', 'systemd', 'user')

async function relayPublicKey() {
  let publicKey = await optional(relayKey + '.pub')
  if (publicKey === undefined) {
    const exists = await access(relayKey).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return false
    })
    if (!exists) await tool('/usr/bin/ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'SymphonAI phone relay', '-f', relayKey])
    publicKey = await readFile(relayKey + '.pub', 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return tool('/usr/bin/ssh-keygen', ['-y', '-f', relayKey])
    })
    await publish(relayKey + '.pub', publicKey.trim() + '\n')
  }
  if (await optional(relayKnownHosts) === undefined) await publish(relayKnownHosts, '')
  return publicKey.trim()
}

function relayArgs(relay: Relay & { externalPort: number }, trust: boolean) {
  return ['-F', '/dev/null', '-4', '-N', '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes',
    '-o', 'IdentityAgent=none', '-o', 'ForwardAgent=no', '-o', 'UpdateHostKeys=no', '-o', 'ConnectTimeout=8',
    '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-o', 'ExitOnForwardFailure=yes',
    '-o', 'GlobalKnownHostsFile=/dev/null', '-o', 'UserKnownHostsFile=' + JSON.stringify(relayKnownHosts),
    '-o', 'StrictHostKeyChecking=' + (trust ? 'accept-new' : 'yes'),
    '-i', relayKey, '-R', '0.0.0.0:' + relay.externalPort + ':127.0.0.1:' + relay.externalPort,
    '-l', relay.sshUser, relay.relayHost]
}

function publicPort(host: string, port: number) {
  return new Promise<boolean>(resolve => {
    const socket = connect({ host, port, family: 4 })
    const finish = (ok: boolean) => { socket.destroy(); resolve(ok) }
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
    socket.setTimeout(3500, () => finish(false))
  })
}

function publicCertificate(domain: string, host: string, port: number) {
  return new Promise<boolean>(resolve => {
    const socket = connectTLS({ host, port, servername: domain, rejectUnauthorized: !testIssuer })
    const finish = (ok: boolean) => { socket.destroy(); resolve(ok) }
    socket.once('secureConnect', () => {
      const certificate = socket.getPeerX509Certificate()
      finish(!!certificate?.checkHost(domain) && certificate.validToDate.getTime() > Date.now())
    })
    socket.once('error', () => finish(false))
    socket.setTimeout(4000, () => finish(false))
  })
}

async function checkRelay(relay: Relay & { externalPort: number }, previous?: Phone) {
  const hint = 'Install the public key on the relay and allow remote forwarding with GatewayPorts clientspecified.'
  if (previous?.route === 'relay' && previous.relayHost === relay.relayHost && previous.sshUser === relay.sshUser &&
      previous.externalPort === relay.externalPort && await systemctl('is-active', relayService).catch(() => '') === 'active\n') {
    return await publicPort(relay.relayHost, relay.externalPort) ? {} :
      { problem: 'The relay port is closed. Allow it in the relay server and cloud firewall.' }
  }
  await relayPublicKey()
  return new Promise<{ problem?: string }>(resolve => {
    const child = spawn('/usr/bin/ssh', ['-v', ...relayArgs(relay, true)], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, LC_ALL: 'C' } })
    const lines = createInterface({ input: child.stderr })
    let checking = false
    let result: { problem?: string } | undefined
    const finish = (problem?: string) => {
      if (result) return
      result = { problem }
      clearTimeout(timer)
      lines.close()
      child.kill()
    }
    const timer = setTimeout(() => finish('The relay SSH check timed out. Check its address and SSH firewall.'), 14_000)
    child.once('error', () => finish(hint))
    child.once('close', () => { clearTimeout(timer); resolve(result ?? { problem: hint }) })
    lines.on('line', line => {
      if (line.includes('REMOTE HOST IDENTIFICATION HAS CHANGED')) {
        finish('The relay SSH host key changed. Verify the server and its SSH host key.')
      }
      if (checking || !line.includes('remote forward success')) return
      checking = true
      void publicPort(relay.relayHost, relay.externalPort).then(ok => finish(ok ? undefined :
        'The relay port is closed. Set GatewayPorts clientspecified and allow the port in the relay server and cloud firewall.'))
    })
  })
}

async function relayIPv4(host: string) {
  if (isIPv4(host)) return host
  const addresses = await resolve4(host).catch(() => [])
  if (addresses.length !== 1) throw new Error('Give the relay a hostname with one fixed IPv4 address.')
  return addresses[0]
}

type CloudflareRow = { id: string; content?: string; proxied?: boolean }
async function cloudflare(path: string, token: string, method = 'GET', record?: object) {
  const base = testIssuer ? 'http://127.0.0.1:18765/client/v4' : 'https://api.cloudflare.com/client/v4'
  const response = await fetch(base + path, {
    method, redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: record && JSON.stringify(record),
  })
  const result = await response.json() as { success?: boolean; result?: CloudflareRow[] }
  if (!response.ok || !result.success) throw new Error('Cloudflare DNS update failed. Check the token and its zone permissions.')
  return result.result
}

async function updatePhoneDNS(phone: Phone) {
  const token = (await readFile(tokenFile(phone.addressKind), 'utf8')).trim()
  const address = phone.route === 'relay' ? await relayIPv4(phone.relayHost) : undefined
  if (phone.addressKind === 'duckdns') {
    const url = new URL(testIssuer ? 'http://127.0.0.1:18765/update' : 'https://www.duckdns.org/update')
    url.search = new URLSearchParams({ domains: phone.domain.split('.')[0], token, ip: address ?? '' }).toString()
    const result = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(8000) }).catch(() => undefined)
    if (!result?.ok || (await result.text()).trim() !== 'OK') throw new Error('DuckDNS update failed. Check the name and token.')
    return
  }
  try {
    const ipSource = testIssuer ? 'http://127.0.0.1:18765/public-ip' : 'https://api.ipify.org'
    const ipResponse = address ? undefined : await fetch(ipSource, { redirect: 'error', signal: AbortSignal.timeout(8000) })
    const ip = address ?? (ipResponse?.ok ? (await ipResponse.text()).trim() : '')
    if (!isIPv4(ip)) throw new Error('Could not determine the public IPv4 address.')
    const labels = phone.domain.split('.')
    let zone: CloudflareRow | undefined
    for (let index = 0; index < labels.length - 1 && !zone; index++) {
      zone = (await cloudflare('/zones?name=' + labels.slice(index).join('.'), token))?.[0]
    }
    if (!zone) throw new Error('Cloudflare could not find the domain. Give the token Zone Read and DNS Edit for that zone.')
    for (const name of [phone.domain, '*.' + phone.domain]) {
      const records = '/zones/' + encodeURIComponent(zone.id) + '/dns_records'
      const existing = await cloudflare(records + '?' + new URLSearchParams({ type: 'A', name }), token)
      if (!Array.isArray(existing) || existing.length > 1) throw new Error('Keep at most one Cloudflare A record for ' + name + '.')
      const current = existing[0]
      if (current?.content === ip && current.proxied === false) continue
      const record = { type: 'A', name, content: ip, proxied: false, ttl: 60 }
      if (current) await cloudflare(records + '/' + encodeURIComponent(current.id), token, 'PATCH', record)
      else await cloudflare(records, token, 'POST', record)
    }
  } catch (error) {
    if (error instanceof Error && /^(Cloudflare |Keep at most |Could not determine )/.test(error.message)) throw error
    throw new Error('Cloudflare DNS update failed. Check the token, zone permissions, and network.')
  }
}

async function disabledPhoneRoutes() {
  for (const unit of [dnsTimer, 'symphonai-duckdns.timer', relayService]) {
    if (await optional(join(phoneUnits, unit)) !== undefined) await systemctl('disable', '--now', unit)
  }
  for (const unit of [dnsService, 'symphonai-duckdns.service']) {
    if (await optional(join(phoneUnits, unit)) !== undefined) await systemctl('stop', unit)
  }
}

async function checkPhone(phone: Phone) {
  const [addresses, ipv6] = await Promise.all([resolve4(phone.domain).catch(() => []),
    phone.addressKind === 'cloudflare' ? resolve6(phone.domain).catch(() => []) : []])
  if (addresses.length !== 1) {
    return { reachable: false, problem: 'DNS check failed. Verify the name and token and wait for one IPv4 address to resolve.' }
  }
  if (ipv6.length) {
    return { reachable: false, problem: 'DNS returned an IPv6 address. Remove the AAAA record so phones use the configured IPv4 route.' }
  }
  if (phone.route === 'relay') {
    const ip = await relayIPv4(phone.relayHost).catch(() => undefined)
    if (addresses[0] !== ip) {
      return { reachable: false, problem: 'DNS does not point to the relay. Verify the address and token, then wait for DNS to update.' }
    }
    if ((await systemctl('is-active', relayService).catch(() => '')).trim() !== 'active') {
      return { reachable: false, problem: 'The relay tunnel is down. Check the SSH key and server settings with pnpm run phone-access.' }
    }
  }
  if (!await hasCertificate(phone.domain, phone.externalPort)) {
    return { reachable: false, problem: 'The certificate is unavailable. Verify the address and token with pnpm run phone-access.' }
  }
  if (await publicCertificate(phone.domain, addresses[0], phone.externalPort)) return { reachable: true }
  return { reachable: false, problem: phone.route === 'relay' ?
    'The public TLS check failed. Allow the phone port in the relay server and cloud firewall, then check the tunnel.' : 'Public check failed.' }
}

async function reconcilePhone(phone: Phone) {
  await prepareCaddy()
  await prepareCA()
  await mkdir(phoneUnits, { recursive: true, mode: 0o700 })
  const executable = '%h/.symphonai-app/server/current/node %h/.symphonai-app/server/current/server.mjs'
  for (const [name, configuration] of Object.entries({
    'symphonai-caddy.service': `[Unit]
Description=SymphonAI phone access
[Service]
ExecStart=${executable} --run-caddy
ExecReload=${executable} --reload-caddy
Restart=on-failure
[Install]
WantedBy=default.target
`,
    [dnsService]: `[Unit]
Description=Update SymphonAI phone DNS
[Service]
Type=oneshot
ExecStart=${executable} --update-phone-dns
`,
    [dnsTimer]: `[Unit]
Description=Update SymphonAI phone DNS every five minutes
[Timer]
OnActiveSec=5min
OnUnitActiveSec=5min
[Install]
WantedBy=timers.target
`,
    [relayService]: `[Unit]
Description=SymphonAI phone relay tunnel
[Service]
ExecStart=${executable} --run-phone-relay
Restart=always
RestartSec=10s
[Install]
WantedBy=default.target
`,
  })) await publish(join(phoneUnits, name), configuration)
  await systemctl('daemon-reload')
  await disabledPhoneRoutes()
  await publish(caddyFile, renderCaddy(phone, await mobilePort(), []))
  await systemctl('enable', 'symphonai-caddy.service')
  await systemctl('restart', 'symphonai-caddy.service')
  if (phone.route === 'relay') await systemctl('enable', '--now', relayService)
  const updates = phone.update || phone.addressKind === 'cloudflare'
  if (phone.route === 'relay' || updates) await updatePhoneDNS(phone)
  if (phone.route === 'direct' && updates) await systemctl('enable', '--now', dnsTimer)
  await rm(curlConfig, { force: true })
}

async function runRelay() {
  const phone = await configured()
  if (phone?.route !== 'relay') throw new Error('The relay route is disabled.')
  const child = spawn('/usr/bin/ssh', relayArgs(phone, false), { stdio: ['ignore', 'ignore', 'ignore'] })
  const stop = () => { child.kill('SIGTERM') }
  process.once('SIGTERM', stop)
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('error', () => reject(new Error('Could not start the phone relay.')))
      child.once('close', code => code === 0 ? resolve() : reject(new Error('The phone relay disconnected.')))
    })
  } finally { process.off('SIGTERM', stop) }
}

async function runCaddy(reload: boolean) {
  await prepareCaddy()
  const phone = await configured()
  if (!phone) throw new Error('Phone access is disabled.')
  const token = (await readFile(tokenFile(phone.addressKind), 'utf8')).trim()
  if (!reload) await publish(caddyFile, renderCaddy(phone, await mobilePort(), []))
  const proxy = await proxySecret()
  const args = [reload ? 'reload' : 'run', '--config', caddyFile, '--adapter', 'caddyfile']
  if (reload) args.push('--address', 'unix/' + admin, '--force')
  const providerToken = phone.addressKind === 'cloudflare' ? 'CLOUDFLARE_API_TOKEN' : 'DUCKDNS_API_TOKEN'
  const child = spawn(binary, args, { env: { ...process.env, [providerToken]: token, SYMPHONAI_PROXY_SECRET: proxy }, stdio: ['ignore', 'pipe', 'pipe'] })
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
  return { enabled: !!phone, domain: phone?.domain, externalPort: phone?.externalPort, pairingId: pairing?.id, devices: await devices() }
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
  if (method !== 'GET' && !['add', 'cancel', 'remove'].includes(String(value?.action))) {
    throw new Error('Invalid phone action.')
  }
  return phoneOperation(method, value)
}

export async function authorizedPhoneCommand(header: unknown) {
  if (typeof header !== 'string' || !/^[a-f0-9]{64}$/.test(header)) return false
  const secret = await proxySecret()
  return /^[a-f0-9]{64}$/.test(secret) && timingSafeEqual(Buffer.from(header), Buffer.from(secret))
}

export async function phoneCommandRequest(value: Record<string, unknown>) {
  if (!['settings', 'relay-key', 'check', 'setup', 'disable'].includes(String(value?.action))) {
    throw new Error('Invalid phone access command.')
  }
  try { return await phoneOperation('POST', value) }
  catch (error) {
    if (!(error instanceof Error) || 'code' in error) throw new Error('Could not update phone access on Home.')
    const token = typeof value.token === 'string' ? value.token.trim() : ''
    const message = token ? error.message.replaceAll(token, '[redacted]') : error.message
    throw new Error(message.replace(/\s+/g, ' ').trim())
  }
}

function phoneOperation(method: string, value?: Record<string, unknown>) {
  return serializePhone(async () => {
    if (method === 'GET') return phoneStatus()
    const previous = await configured()
    if (value?.action === 'settings') {
      const saved = await optional(lastPhoneFile)
      return previous ?? (saved ? phoneConfig(JSON.parse(saved)) : {})
    }
    if (value?.action === 'relay-key') return { publicKey: await relayPublicKey() }
    if (value?.action === 'check') {
      if (!previous) throw new Error('Enable phone access first.')
      const result = await checkPhone(previous)
      return { ...result, routerPort: previous.route === 'direct' ? previous.externalPort : undefined }
    }
    if (value?.action === 'setup') {
      const port = Number(await readFile(join(state, 'server-port'), 'utf8'))
      if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid Harness port.')
      const phone = phoneConfig(value)
      const secretPath = tokenFile(phone.addressKind)
      const previousToken = await optional(secretPath)
      const token = (value.token || previousToken)
      const tokenPattern = phone.addressKind === 'duckdns' ? /^[0-9a-fA-F-]{32,64}$/ : /^[a-zA-Z0-9_-]{20,128}$/
      if (typeof token !== 'string' || !tokenPattern.test(token.trim())) {
        throw new Error(phone.addressKind === 'duckdns' ? 'Enter a valid DuckDNS token.' : 'Enter a valid Cloudflare API token.')
      }
      if (phone.externalPort === port || phone.externalPort === await mobilePort()) throw new Error('Choose a port different from the Harness and mobile API ports.')
      if (phone.route === 'relay') {
        const result = await checkRelay(phone, previous)
        if (result.problem) throw new Error(result.problem)
      }
      if (pairing && previous) await closePairing(previous)
      try {
        await publish(secretPath, token.trim())
        await publish(phoneFile, JSON.stringify(phone))
        await reconcilePhone(phone)
      } catch (error) {
        if (previousToken !== undefined) await publish(secretPath, previousToken)
        else await rm(secretPath, { force: true })
        if (previous) {
          await publish(phoneFile, JSON.stringify(previous))
          await reconcilePhone(previous).catch(() => {})
        } else {
          await disabledPhoneRoutes().catch(() => {})
          await systemctl('disable', '--now', 'symphonai-caddy.service').catch(() => {})
          await rm(phoneFile, { force: true })
        }
        throw error
      }
      return { address: `https://${phone.domain}:${phone.externalPort}` }
    }
    if (value?.action === 'remove' && typeof value.id === 'string' && /^[a-f0-9-]{36}$/.test(value.id)) {
      await forgetDevice(value.id)
      if (previous) {
        if (pairing) {
          await writePairingMode(previous, false)
          clearPairing()
        }
        // Restart drops existing connections and session tickets as well as the removed leaf.
        await systemctl('restart', 'symphonai-caddy.service')
      }
      return {}
    }
    if (!previous) throw new Error('Enable phone access first.')
    if (value?.action === 'disable') {
      if (pairing) await closePairing(previous)
      await publish(lastPhoneFile, JSON.stringify(previous))
      await disabledPhoneRoutes()
      await systemctl('disable', '--now', 'symphonai-caddy.service')
      for (const file of [phoneFile, tokenFile('duckdns'), tokenFile('cloudflare'), curlConfig]) await rm(file, { force: true })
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
      deleteIn(path: string[]): boolean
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
const anchor = process.env.SYMPHONAI_CREDENTIAL_ANCHOR ?? join(runtime, 'package.json')

async function ubuntuCredentials() {
  try { return credentialDocument(anchor, (await optional(credentialFile)) ?? '') }
  catch { throw new Error(ubuntuCredentialError) }
}

export const inferenceReference = (name: string) => referenceName.test(name) &&
  !/(?:^|_)(?:ADMIN|BILLING|MANAGEMENT)(?:_|$)/iu.test(name)

async function mergeCredentials(incoming: CredentialRefs, allowed: string[], synchronize = false, deleteNames: readonly string[] = []) {
  const { withFileLock, writeFileAtomic } = credentialPackages(anchor)('@deepseek-ai/dsh-atomic-write') as {
    withFileLock<T>(file: string, action: () => Promise<T>, options: { waitMs: number }): Promise<T>
    writeFileAtomic(file: string, content: string, options: { mode: number; dirMode: number }): Promise<void>
  }
  return withFileLock(credentialFile, async () => {
    const { doc, refs, refsMap } = await ubuntuCredentials()
    let hasRefsMap = refsMap
    const overwrite = new Set(allowed)
    const result = { added: [] as string[], replaced: [] as string[], skipped: [] as string[], removed: [] as string[] }
    const managedFile = join(state, 'mac-credential-names.json')
    if (synchronize) {
      await mkdir(state, { recursive: true, mode: 0o700 })
      const previous: unknown = JSON.parse(await optional(managedFile) ?? '[]')
      if (!Array.isArray(previous) || previous.some(name => typeof name !== 'string' || !inferenceReference(name))) {
        throw new Error('Invalid managed credential names.')
      }
      const managed = new Set<string>([...previous, ...Object.keys(incoming)])
      if (managed.size !== previous.length) await publish(managedFile, JSON.stringify([...managed].sort()))
      for (const name of previous) {
        if (!Object.hasOwn(incoming, name) && Object.hasOwn(refs, name) && doc.deleteIn(['refs', name])) result.removed.push(name)
      }
    }
    for (const name of deleteNames) {
      if (Object.hasOwn(refs, name) && doc.deleteIn(['refs', name])) result.removed.push(name)
    }
    for (const [name, value] of Object.entries(incoming)) {
      const existing = Object.hasOwn(refs, name)
      if (synchronize && existing && refs[name] === value) continue
      if (existing && !overwrite.has(name)) {
        if (refs[name] !== value) result.skipped.push(name)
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
    if (result.added.length || result.replaced.length || result.removed.length) {
      await writeFileAtomic(credentialFile, doc.toString({ lineWidth: 0 }), { mode: 0o600, dirMode: 0o700 })
    }
    if (synchronize) await publish(managedFile, JSON.stringify(Object.keys(incoming).sort()))
    return result
  }, { waitMs: 10_000 })
}

async function readInput(limit: number, tooLarge: string, input: AsyncIterable<Buffer> = process.stdin) {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of input) {
    bytes += chunk.length
    if (bytes > limit) throw new Error(tooLarge)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function pushKeyCommand(remove: boolean) {
  try {
    const key = remove ? null : await readInput(8192, invalidPushKey)
    if (!remove) await mkdir(state, { recursive: true, mode: 0o700 })
    await homePush.changeKey(key)
    console.log(remove ? 'Push key removed.' : 'Push key set.')
  } catch (error) {
    console.log(error instanceof Error && error.message === invalidPushKey ? invalidPushKey :
      remove ? 'Could not remove the push key on Home.' : 'Could not set the push key on Home.')
    process.exitCode = 1
  }
}

async function phoneAccessCommand() {
  try {
    const input = await readInput(8192, 'Phone access input is too large.')
    const port = Number(await readFile(join(state, 'server-port'), 'utf8'))
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error()
    const secret = await proxySecret()
    if (!/^[a-f0-9]{64}$/.test(secret)) throw new Error()
    await new Promise<void>((resolve, reject) => {
      const request = httpRequest({
        hostname: '127.0.0.1', port, path: '/symphonai/phone-command', method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-SymphonAI-Phone-Command': secret },
        signal: AbortSignal.timeout(590_000),
      }, response => {
        void readInput(8192, 'Phone access result is too large.', response).then(output => {
          if (response.statusCode !== 200 && response.statusCode !== 400) throw new Error()
          console.log(output)
        }).then(resolve, reject)
      })
      request.once('error', reject)
      request.end(input)
    })
  } catch {
    console.log(JSON.stringify({ error: 'Could not reach Home’s phone service. Start Home and try again.' }))
    process.exitCode = 1
  }
}

async function readCredentialInput() {
  const text = await readInput(4 * 1024 * 1024, 'Credential transfer is too large.')
  try { return JSON.parse(text) as { rows?: unknown; refs?: unknown; replace?: unknown; names?: unknown } }
  catch { throw new Error('Invalid credential transfer.') }
}

const billingNames = ['SYMPHONAI_ANTHROPIC_ADMIN_KEY', 'SYMPHONAI_OPENAI_ADMIN_KEY', 'SYMPHONAI_XAI_MANAGEMENT_KEY']
const billingLedger = join(state, 'billing', 'providers.json')

function inferenceNames(input: unknown) {
  if (!Array.isArray(input) || input.some(name => typeof name !== 'string' || !inferenceReference(name))) {
    throw new Error('Invalid inference references.')
  }
  return input as string[]
}

async function credentialCommand(command: string) {
  try {
    const input = await readCredentialInput()
    if (command === '--export-inference') {
      const { refs } = await ubuntuCredentials()
      const allowed = new Set(inferenceNames(input.names))
      process.stdout.write(JSON.stringify({ refs: Object.fromEntries(Object.entries(refs).filter(([name]) => allowed.has(name))) }))
      return
    }
    if (command === '--strip-local-billing') {
      await mergeCredentials({}, [], false, billingNames)
      await rm(billingLedger, { force: true })
      console.log('{}')
      return
    }
    if (command === '--sync-credentials' && input.refs === undefined) {
      throw new Error('Credential export failed.')
    }
    const refs = referenceMap(input.refs ?? {})
    if (command === '--sync-credentials') {
      if (Object.keys(refs).some(name => !inferenceReference(name))) throw new Error('Invalid credential transfer.')
      console.log(JSON.stringify(await mergeCredentials(refs, Object.keys(refs), true)))
      return
    }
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
    const message = error instanceof Error && error.message === ubuntuCredentialError ? ubuntuCredentialError : 'Could not apply credential settings.'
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
  const { version, commit, content, dsh: harness } = JSON.parse(await readFile(join(resources, 'versions.json'), 'utf8'))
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
    await publish(metadata, JSON.stringify({ port, token, version, commit, content, harness, pid: process.pid }) + '\n')
    await host.exited
    if (!stopping) throw new Error('Harness stopped unexpectedly.')
  } finally {
    await runner.dispose()
    await closeAbandonedPairing().catch(() => console.error('Could not close the phone pairing listener.'))
    await rm(metadata, { force: true })
  }
}

export const macRelayCloseMessages = ['Mac relay closed.', 'Mac relay refused.', 'Invalid Mac relay.', 'Mac relay failed.'] as const

// The SSH channel supplies one bounded registration and remains open for its lease.
async function relayMac() {
  let message: string = 'Mac relay closed.'
  try { await leaseMac() }
  catch (error) {
    message = macRelayCloseMessages.find(message => error instanceof Error && error.message === message) ?? 'Mac relay failed.'
    throw new Error(message)
  } finally {
    process.stdin.destroy()
    process.stdout.write('closed ' + message + '\n')
  }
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
  const credentialCommands = ['--merge-credentials', '--sync-credentials', '--import-install-state', '--export-inference', '--strip-local-billing']
  const task = command === '--mobile-relay' ? relayMac()
    : command === '--phone-access' ? phoneAccessCommand()
    : command === '--set-push-key' || command === '--remove-push-key' ? pushKeyCommand(command === '--remove-push-key')
    : credentialCommands.includes(command) ? credentialCommand(command)
    : process.argv.includes('--run-caddy') ? runCaddy(false)
    : process.argv.includes('--reload-caddy') ? runCaddy(true)
    : command === '--prepare-caddy' ? prepareCaddy()
    : command === '--run-phone-relay' ? runRelay()
    : command === '--update-phone-dns' ? configured().then(phone => phone?.route === 'direct' ? updatePhoneDNS(phone) : undefined)
    : run()
  void task.catch(error => {
    // Never render startup URLs or arbitrary nested errors here.
    const message = error instanceof Error ? error.message : 'Unknown startup failure.'
    console.error('SymphonAI server: ' + message.replace(/https?:\/\/\S+/g, '[address masked]'))
    process.exitCode = 1
  })
}
