import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { access, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { exportedModelRows } from './model-settings.js'
import { credentialDocument, inferenceReference, referenceName, ubuntuCredentialError } from './server.js'

interface Layer { key: string; digest: string }
interface Version { version: string; commit: string; content: string; dsh: string; bundle: Layer; platforms: Record<string, Layer> }
export interface RemoteServer {
  port: number
  token: string
  version: string
  commit: string
  harness: string
  pid: number
}
type Progress = (step: string) => void
const installation = /^[\w.-]+-[a-f0-9]{7,40}(?:-[a-f0-9]{12})?$/
const quote = (arg: string) => "'" + arg.replaceAll("'", "'\\''") + "'"

export function sshArguments(host: string, options: string[] = []) {
  if (!/^(?:[A-Za-z0-9_.-]+@)?[A-Za-z0-9_][A-Za-z0-9_.:-]*$/.test(host)) throw new Error('Invalid SSH host.')
  const config = process.env.SYMPHONAI_SSH_CONFIG
  return [...(config ? ['-F', config] : []), '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=12', ...options, '--', host]
}

export class RemoteError extends Error {
  constructor(message: string, readonly kind: 'auth' | 'network' | 'packages', readonly keyPath?: string) { super(message) }
}

export function remoteError(step: string, stderr: string) {
  if (/permission denied \(|no supported authentication/i.test(stderr)) return new RemoteError('SSH authentication failed.', 'auth')
  if (/could not resolve|connection refused|timed out|no route to host|network is unreachable|connection reset|connection closed by|broken pipe/i.test(stderr)) {
    return new RemoteError('SSH host unreachable.', 'network')
  }
  if (/host key verification failed/i.test(stderr)) return new Error('SSH host key verification failed.')
  const phase = [...stderr.matchAll(/SYMPHONAI_STEP:([a-z-]+)/g)].at(-1)?.[1]
  return new Error(phase ? `Server install failed at ${phase}.` : step)
}

export function diagnoseAuthentication(host: string) {
  return new Promise<RemoteError>(resolve => {
    const child = execFile('/usr/bin/ssh', [
      ...sshArguments(host, ['-v', '-o', 'ControlMaster=no', '-o', 'ControlPath=none']), 'true',
    ], { timeout: 15_000, maxBuffer: 128 * 1024 }, (_error, _stdout, stderr) => {
      let accepted: string | undefined
      let refused = false
      for (const line of stderr.split('\n')) {
        if (!/^debug[123]: /.test(line)) continue
        const key = /^debug1: Server accepts key: (.+?) \S+ (?:SHA256:|MD5:)/.exec(line)?.[1]
        if (key && !/[\x00-\x1f]/.test(key) && key.length < 4096) { accepted = key; refused = false }
        if (accepted && /read_passphrase:|no more authentication methods|authentications that can continue|sign_and_send_pubkey.*(?:failed|refused)/i.test(line)) refused = true
        if (/Authentication succeeded|Authenticated to/.test(line)) { accepted = undefined; refused = false }
      }
      resolve(new RemoteError('SSH authentication failed.', 'auth', refused ? accepted : undefined))
    })
    child.stdin?.end()
  })
}

export function sshRead(host: string, command: string, step: string, input?: string, timeout = 30_000) {
  return new Promise<string>((resolve, reject) => {
    const child = execFile('/usr/bin/ssh', [...sshArguments(host), command], { timeout, maxBuffer: 256 * 1024 },
      (error, stdout, stderr) => error ? reject(remoteError(step, stderr)) : resolve(stdout))
    child.stdin?.on('error', () => {})
    child.stdin?.end(input)
  })
}

function scriptCommand(script: string, args: string[] = []) {
  return 'sh -c ' + quote(script) + ' sh ' + args.map(quote).join(' ')
}

const probe = scriptCommand(`
set -eu
. /etc/os-release
printf '%s %s %s\\n' "$ID" "$VERSION_ID" "$(uname -m)"
root="$HOME/.symphonai-app/server"
test ! -L "$root/current" || readlink "$root/current"
if test -L "$root/previous"; then printf 'previous:%s\n' "$(readlink "$root/previous")"; fi
for layer in "$root"/layers/runtime-* "$root"/layers/bundle-*; do
  if test -d "$layer" && test ! -L "$layer"; then basename "$layer"; fi
done
test ! -e "$root/.models-transferred" || printf '%s\\n' models-transferred
test ! -f "$HOME/.symphonai-app/symphonai/phone.json" || printf '%s\\n' phone-configured
`)

const storeArchive = `
set -eu
umask 077
root="$HOME/.symphonai-app/server"
mkdir -p "$root"
cat > "$root/$1"
`

async function upload(host: string, file: string, remoteName: string) {
  const child = spawn('/usr/bin/ssh', [...sshArguments(host), scriptCommand(storeArchive, [remoteName])],
    { stdio: ['pipe', 'ignore', 'pipe'] })
  let diagnostic = ''
  child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-8192) })
  const closed = new Promise<void>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', code => code === 0 ? resolve() : reject(remoteError('Server install failed at upload.', diagnostic)))
  })
  const timer = setTimeout(() => { child.kill('SIGKILL') }, 180_000)
  try { await Promise.all([closed, pipeline(createReadStream(file), child.stdin)]) }
  catch (error) {
    child.kill()
    if (error instanceof RemoteError) throw error
    throw remoteError('Server install failed at upload.', diagnostic)
  }
  finally { clearTimeout(timer) }
}

const install = `
set -eu
umask 077
version="$1"
runtime="$2"
bundle="$3"
runtime_upload="$4"
runtime_digest="$5"
bundle_upload="$6"
bundle_digest="$7"
metadata="$8"
base="$9"
transaction="\${10}"
home="$HOME/.symphonai-app"
root="$home/server"
units="$HOME/.config/systemd/user"
mkdir -p "$root/layers" "$home/symphonai" "$units"
cd "$root"
exec 9>.install-lock
flock 9
stage=
trap 'test -z "$stage" || rm -rf -- "$stage"; test -z "$runtime_upload" || rm -f -- "$runtime_upload"; test -z "$bundle_upload" || rm -f -- "$bundle_upload"' EXIT
export XDG_RUNTIME_DIR="\${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
export DBUS_SESSION_BUS_ADDRESS="\${DBUS_SESSION_BUS_ADDRESS:-unix:path=$XDG_RUNTIME_DIR/bus}"
step() { printf 'SYMPHONAI_STEP:%s\n' "$1" >&2; }
stage_layer() {
  layer="$1"
  upload="$2"
  digest="$3"
  if test -d "layers/$layer"; then return; fi
  step checksum
  test -n "$upload"
  printf '%s  %s\n' "$digest" "$upload" | sha256sum -c >/dev/null
  stage=$(mktemp -d layers/.install-XXXXXXXX)
  step extract
  tar -xzf "$upload" -C "$stage"
  case "$layer" in
    runtime-*)
      step native-install
      (cd "$stage/runtime" && PATH="$(pwd)/bin:$PATH" ./bin/pnpm install --ignore-workspace --frozen-lockfile --prod </dev/null) >&2
      ;;
  esac
  mv -T "$stage" "layers/$layer"
  stage=
}
stage_layer "$runtime" "$runtime_upload" "$runtime_digest"
stage_layer "$bundle" "$bundle_upload" "$bundle_digest"
step activate
old=$(readlink current || :)
if test "$old" != "$base" && test "$old" != "$version"; then
  step concurrent-update
  exit 1
fi
if ! test -d "$version"; then
  stage=$(mktemp -d .install-XXXXXXXX)
  cp -a "layers/$bundle/." "$stage"
  for component in node runtime pnpm; do ln -s "../layers/$runtime/$component" "$stage/$component"; done
  printf '%s\n' "$bundle" > "$stage/.bundle-layer"
  printf '%s\n' "$metadata" > "$stage/versions.json"
  mv -T "$stage" "$version"
  stage=
fi
if test "$old" != "$version"; then
  if ! test -e .models-transferred; then
    DSH_HOME="$home" "$root/$version/node" "$root/$version/server.mjs" --import-install-state
    : > .models-transferred
  fi
  if test -n "$old"; then
    ln -sfnT "$old" .previous-next
    mv -Tf .previous-next previous
  fi
  printf '%s\n' "$transaction" > "$version/.activation"
  ln -sfnT "$version" .current-next
  mv -Tf .current-next current
fi
step systemd-unit
unit_tmp=$(mktemp "$units/.symphonai-XXXXXXXX")
cat > "$unit_tmp" <<'UNIT'
[Unit]
Description=SymphonAI Harness host
[Service]
WorkingDirectory=%h/.symphonai-app
Environment=DSH_HOME=%h/.symphonai-app
Environment=NARB_NATIVE_CACHE_DIR=%h/.symphonai-app/symphonai/native-cache
ExecStart=%h/.symphonai-app/server/current/node %h/.symphonai-app/server/current/server.mjs
Restart=on-failure
RestartSec=3
[Install]
WantedBy=default.target
UNIT
mv -f "$unit_tmp" "$units/symphonai.service"
if ! loginctl enable-linger "$(id -un)" 2>/dev/null; then
  if ! test "$(loginctl show-user "$(id -u)" -p Linger --value 2>/dev/null || :)" = yes; then
    printf 'linger:%s\\n' "$(id -un)"
  fi
fi
step systemd-start
systemctl --user daemon-reload
systemctl --user enable symphonai.service >&2
if test "$old" != "$version"; then systemctl --user restart symphonai.service; else systemctl --user start symphonai.service; fi
`

const ready = `
set -eu
root="$HOME/.symphonai-app"
export XDG_RUNTIME_DIR="\${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
export DBUS_SESSION_BUS_ADDRESS="\${DBUS_SESSION_BUS_ADDRESS:-unix:path=$XDG_RUNTIME_DIR/bus}"
for n in $(seq 1 120); do
  if test "$(readlink "$root/server/current")" = "$1" &&
     systemctl --user is-active --quiet symphonai.service && test -s "$root/symphonai/server.json"; then
    pid=$(systemctl --user show --property MainPID --value symphonai.service)
    if "$root/server/current/node" -e '
      const live = require(process.argv[1])
      const pkg = require(process.argv[2])
      if (live.version !== pkg.version || live.commit !== pkg.commit || live.content !== pkg.content || live.pid !== Number(process.argv[3]) ||
          [pkg.version, pkg.commit, pkg.content].join("-") !== process.argv[4]) process.exit(1)
    ' "$root/symphonai/server.json" "$root/server/current/versions.json" "$pid" "$1"; then exit 0; fi
  fi
  sleep 1
done
exit 1
`

const rollback = `
set -eu
cd "$HOME/.symphonai-app/server" 2>/dev/null || exit 0
exec 9>.install-lock
flock 9
test "$(readlink current || :)" = "$1" || exit 0
test "$(cat "$1/.activation" 2>/dev/null || :)" = "$4" || exit 0
export XDG_RUNTIME_DIR="\${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
export DBUS_SESSION_BUS_ADDRESS="\${DBUS_SESSION_BUS_ADDRESS:-unix:path=$XDG_RUNTIME_DIR/bus}"
if test -n "$2"; then
  if test "$(readlink previous || :)" != "$2" || ! test -d "$2"; then exit 1; fi
  ln -sfnT "$2" .current-next
  mv -Tf .current-next current
  if test -n "$3" && test "$3" != "$2" && test -d "$3"; then
    ln -sfnT "$3" .previous-next
    mv -Tf .previous-next previous
  else
    rm -f previous
  fi
  systemctl --user restart symphonai.service
else
  systemctl --user stop symphonai.service
  rm -f current
fi
`

const prune = `
set -eu
cd "$HOME/.symphonai-app/server"
exec 9>.install-lock
flock 9
active=$(readlink current)
test "$active" = "$1" || exit 0
previous=$(readlink previous || :)
for folder in [0-9]*-*; do
  test -d "$folder" && test ! -L "$folder" || continue
  case "$folder" in *[!A-Za-z0-9._-]*) continue;; esac
  test -f "$folder/versions.json" || continue
  if test "$folder" != "$active" && test "$folder" != "$previous"; then rm -rf -- "$folder"; fi
done
for layer in layers/runtime-* layers/bundle-*; do
  test -d "$layer" && test ! -L "$layer" || continue
  case "$layer" in *[!A-Za-z0-9_./-]*) continue;; esac
  keep=false
  for release in "$active" "$previous"; do
    test -n "$release" || continue
    if test "$(readlink "$release/runtime" || :)" = "../$layer/runtime" ||
       test "$(cat "$release/.bundle-layer" 2>/dev/null || :)" = "\${layer#layers/}"; then keep=true; fi
  done
  if test "$keep" = false; then rm -rf -- "$layer"; fi
done
`

export async function readRemoteServer(host: string): Promise<RemoteServer> {
  const raw = await sshRead(host, scriptCommand(`
file="$HOME/.symphonai-app/symphonai/server.json"
if test -s "$file"; then cat "$file"
else
  export XDG_RUNTIME_DIR="\${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
  case "$(systemctl --user is-active symphonai.service 2>/dev/null)" in
    active|activating|reloading) printf '%s' starting ;;
    *) exit 1 ;;
  esac
fi
`), 'Server did not start.')
  if (raw === 'starting') throw new RemoteError('Server is starting.', 'network')
  try {
    const result: RemoteServer = JSON.parse(raw)
    if (!Number.isInteger(result.port) || result.port < 1024 || result.port > 65535 ||
        typeof result.token !== 'string' || !/^[A-Za-z0-9_-]+$/.test(result.token) || !Number.isInteger(result.pid) ||
        !installation.test(result.version + '-' + result.commit) || typeof result.harness !== 'string') throw new Error()
    return result
  } catch { throw new Error('Server did not start with valid connection data.') }
}

function macAnchor() {
  const packaged = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  return packaged && !process.defaultApp ? join(packaged, 'runtime', 'package.json') : import.meta.url
}

async function macCredentials() {
  const refs = new Map<string, string>()
  const file = join(process.env.DSH_HOME || join(homedir(), '.symphonai-app'), '.credentials.yaml')
  const raw = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw new Error('Could not read this Mac’s credential file.')
  })
  if (raw === undefined) return refs
  try {
    for (const [name, value] of Object.entries(credentialDocument(macAnchor(), raw).refs)) {
      if (inferenceReference(name)) refs.set(name, value)
    }
  } catch { throw new Error('This Mac’s credential file could not be parsed.') }
  return refs
}

export async function macCredentialSnapshot(names: unknown) {
  const allowed = new Set(credentialNames(names).filter(inferenceReference))
  const refs = [...await macCredentials()].filter(([name]) => allowed.has(name))
  return JSON.stringify({ refs: Object.fromEntries(refs.sort(([left], [right]) => left.localeCompare(right))) })
}

export async function syncCredentials(host: string, snapshot: string) {
  const raw = await sshRead(host, credentialRemote('--sync-credentials'), 'Could not sync API keys to Ubuntu.', snapshot)
  return credentialNames(credentialReply(raw).replaced)
}

type CredentialPlan = { added: string[]; replace: string[] }
type CredentialResult = { added: string[]; replaced: string[]; skipped: string[] }
const credentialRemote = (option: string) => scriptCommand(`
home="$HOME/.symphonai-app"
root="$home/server/current"
DSH_HOME="$home" "$root/node" "$root/server.mjs" "$1"
`, [option])

function credentialProcess(host: string | undefined, command: string) {
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1',
    DSH_HOME: process.env.DSH_HOME || join(homedir(), '.symphonai-app'),
    SYMPHONAI_CREDENTIAL_ANCHOR: macAnchor() }
  return host
    ? spawn('/usr/bin/ssh', [...sshArguments(host), credentialRemote(command)], { stdio: ['pipe', 'pipe', 'ignore'] })
    : spawn(process.execPath, [fileURLToPath(new URL('./server.js', import.meta.url)), command], { env, stdio: ['pipe', 'pipe', 'ignore'] })
}

async function transferCredentials(host: string, names: unknown, migrate: boolean) {
  const allowed = credentialNames(names).filter(inferenceReference)
  const from = credentialProcess(migrate ? undefined : host, migrate ? '--export-hub-state' : '--export-inference')
  const to = credentialProcess(migrate ? host : undefined, migrate ? '--import-hub-state' : '--sync-credentials')
  const complete = (child: typeof from) => new Promise<void>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', code => code === 0 ? resolve() : reject(new Error('Credential process failed.')))
  })
  const timeout = setTimeout(() => { from.kill(); to.kill() }, 30_000)
  try {
    from.stdin.on('error', () => {})
    from.stdin.end(JSON.stringify({ names: allowed }))
    const result = (async () => {
      let reply = ''
      for await (const chunk of to.stdout) {
        reply += chunk
        if (reply.length > 256 * 1024) throw new Error('Credential response is too large.')
      }
      return credentialReply(reply)
    })()
    const [reply] = await Promise.all([result, pipeline(from.stdout, to.stdin), complete(from), complete(to)])
    return reply
  } catch { throw new Error('Could not transfer API keys between Home and This Mac.') }
  finally { clearTimeout(timeout); from.kill(); to.kill() }
}

export const pullHubCredentials = (host: string, names: unknown) => transferCredentials(host, names, false)
export const migrateHubCredentials = (host: string, names: unknown) => transferCredentials(host, names, true)

export async function clearMacBilling() {
  const child = credentialProcess(undefined, '--strip-local-billing')
  child.stdin.end('{}')
  const exited = new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', resolve) })
  let result = ''
  for await (const chunk of child.stdout) result += chunk
  if (await exited !== 0) throw new Error('Could not remove local billing.')
  credentialReply(result)
}

function credentialReply(raw: string): Record<string, unknown> {
  let reply
  try { reply = JSON.parse(raw) }
  catch { throw new Error('Ubuntu did not return a credential status.') }
  if (!reply || typeof reply !== 'object') throw new Error('Ubuntu did not return a credential status.')
  if (reply.error === ubuntuCredentialError) throw new Error(ubuntuCredentialError)
  if (reply.error) throw new Error('Could not copy API keys to Ubuntu.')
  return reply as Record<string, unknown>
}

function credentialNames(value: unknown): string[] {
  if (!Array.isArray(value) || value.some(name => typeof name !== 'string' || !referenceName.test(name))) {
    throw new Error('Ubuntu did not return API key names.')
  }
  return value
}

export async function planCredentialCopy(host: string, allowed?: readonly string[]): Promise<CredentialPlan> {
  const local = await macCredentials()
  const raw = await sshRead(host, credentialRemote('--credential-names'), 'Could not inspect Ubuntu’s API key names.')
  const existing = new Set(credentialNames(credentialReply(raw).names))
  const names = [...local.keys()].filter(name => !allowed || allowed.includes(name)).sort()
  return { added: names.filter(name => !existing.has(name)), replace: names.filter(name => existing.has(name)) }
}

export async function copyCredentials(host: string, plan: CredentialPlan, overwrite: boolean) {
  const names = overwrite ? [...plan.added, ...plan.replace] : plan.added
  const local = await macCredentials()
  const refs = Object.fromEntries(names.filter(name => referenceName.test(name) && local.has(name)).map(name => [name, local.get(name)!]))
  const raw = await sshRead(host, credentialRemote('--merge-credentials'), 'Could not copy API keys to Ubuntu.',
    JSON.stringify({ refs, replace: overwrite ? plan.replace : [] }))
  const result = credentialReply(raw)
  return { added: credentialNames(result.added), replaced: credentialNames(result.replaced), skipped: credentialNames(result.skipped) } satisfies CredentialResult
}

export async function ensureServer(sshHost: string, progress: Progress = () => {}): Promise<void> {
  progress('Connecting')
  const [machine, ...states] = (await sshRead(sshHost, probe, 'SSH host unreachable.')).trim().split('\n')
  const [os, release, architecture] = machine.split(' ')
  if (os !== 'ubuntu' || !/^\d+\.\d+$/.test(release) || Number(release) < 22.04) throw new Error('Unsupported Ubuntu version. Use Ubuntu 22.04 or newer.')
  const platform = { aarch64: 'linux-arm64', x86_64: 'linux-x64' }[architecture]
  if (!platform) throw new Error('Unsupported Ubuntu architecture.')
  const dev = fileURLToPath(new URL('../../../dist/servers/', import.meta.url))
  const packaged = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  const folder = process.env.SYMPHONAI_SERVER_PACKAGES ?? (packaged && !process.defaultApp ? join(packaged, 'servers') : dev)
  const version: Version = await readFile(join(folder, 'versions.json'), 'utf8').then(JSON.parse)
    .catch(() => { throw new RemoteError('Server packages are missing. Run pnpm run app:install --servers-only in the checkout, or reinstall the Mac app.', 'packages') })
  const runtime = version.platforms?.[platform]
  const bundle = version.bundle
  const digestPattern = /^[a-f0-9]{64}$/
  const validLayer = (layer: Layer | undefined, prefix: string) => !!layer &&
    typeof layer.key === 'string' && layer.key.startsWith(prefix) && /^[a-f0-9]{12}$/.test(layer.key.slice(prefix.length)) && digestPattern.test(layer.digest)
  if (typeof version.dsh !== 'string' || !/^[0-9][A-Za-z0-9.-]*$/.test(version.dsh) ||
      !/^[a-f0-9]{7,40}$/.test(version.commit) || !/^[a-f0-9]{12}$/.test(version.content) ||
      !validLayer(runtime, `runtime-${version.dsh}-${platform}-`) ||
      !validLayer(bundle, `bundle-${version.dsh}-`) || bundle.key !== `bundle-${version.dsh}-${version.content}`) {
    throw new RemoteError('Server packages are out of date. Run pnpm run app:install --servers-only or reinstall the Mac app.', 'packages')
  }
  const content = createHash('sha256').update(JSON.stringify([bundle.key, runtime.key])).digest('hex').slice(0, 12)
  const key = [version.version, version.commit, content].join('-')
  if (!installation.test(key)) throw new Error('Invalid local server package version.')
  const base = states.find(state => installation.test(state)) ?? ''
  const prior = states.find(state => state.startsWith('previous:'))?.slice('previous:'.length) ?? ''
  const previous = installation.test(prior) ? prior : ''
  const transaction = randomUUID()
  const rows = base !== key && !states.includes('models-transferred')
    ? await exportedModelRows(join(process.env.DSH_HOME || join(homedir(), '.symphonai-app'), 'profiles', 'symphonai', 'cordis.patch.yml'), macAnchor()) : []
  const uploads = new Map<Layer, string>()
  let installing = false
  let installed = false
  try {
    for (const layer of [runtime, bundle]) {
      if (states.includes(layer.key)) continue
      progress('Updating server')
      const file = join(folder, layer.key + '.tar.gz')
      try { await access(file) }
      catch { throw new RemoteError('A server layer is missing. Run pnpm run app:install --servers-only or reinstall the Mac app.', 'packages') }
      const remoteName = '.upload-' + randomUUID() + '.tar.gz'
      uploads.set(layer, remoteName)
      await upload(sshHost, file, remoteName)
    }
    const metadata = JSON.stringify({ version: version.version, commit: version.commit, content, dsh: version.dsh })
    installing = true
    const output = await sshRead(sshHost, scriptCommand(install, [key, runtime.key, bundle.key, uploads.get(runtime) ?? '',
      runtime.digest, uploads.get(bundle) ?? '', bundle.digest, metadata, base, transaction]), 'Server install failed.', JSON.stringify({ rows }), 300_000)
    installed = true
    const linger = /^linger:([a-zA-Z0-9_-]+)$/m.exec(output)?.[1]
    if (linger) progress('To keep the server running after logout, run on Ubuntu: sudo loginctl enable-linger ' + linger)
    progress('Starting')
    await sshRead(sshHost, scriptCommand(ready, [key]), 'Server did not start.', undefined, 140_000)
  } catch (error) {
    if (installing && base !== key) {
      try { await sshRead(sshHost, scriptCommand(rollback, [key, base, previous, transaction]), 'Server rollback failed.') }
      catch { throw new Error('Server update failed and rollback could not be confirmed.', { cause: error }) }
    }
    throw error
  } finally {
    if (!installed && uploads.size) {
      await sshRead(sshHost, scriptCommand('cd "$HOME/.symphonai-app/server" && rm -f -- "$@"', [...uploads.values()]),
        'Could not remove server uploads.').catch(() => {})
    }
  }
  if (base !== key) await sshRead(sshHost, scriptCommand(prune, [key]), 'Server install failed at cleanup.')
  if (states.includes('phone-configured')) {
    const folder = '$HOME/.symphonai-app/server/current'
    try { await sshRead(sshHost, `"${folder}/node" "${folder}/server.mjs" --prepare-caddy`, 'Caddy installation failed.', undefined, 140_000) }
    catch { progress('Phone access: Caddy installation or checksum verification failed.') }
  }
}
