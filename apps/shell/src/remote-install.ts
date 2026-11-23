import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { exportedModelRows } from './model-settings.js'

interface Version { version: string; commit: string; dsh: string }
export interface RemoteServer {
  port: number
  token: string
  version: string
  commit: string
  harness: string
  pid: number
}
type Progress = (step: string) => void
const installation = /^[\w.-]+-[a-f0-9]{7,40}$/
const quote = (arg: string) => "'" + arg.replaceAll("'", "'\\''") + "'"

export function sshArguments(host: string, options: string[] = []) {
  if (!/^(?:[A-Za-z0-9_.-]+@)?[A-Za-z0-9_][A-Za-z0-9_.:-]*$/.test(host)) throw new Error('Invalid SSH host.')
  const config = process.env.SYMPHONAI_SSH_CONFIG
  return [...(config ? ['-F', config] : []), '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=12', ...options, '--', host]
}

function remoteError(step: string, stderr: string) {
  if (/permission denied \(|no supported authentication/i.test(stderr)) return new Error('SSH authentication failed.')
  if (/could not resolve|connection refused|operation timed out|no route to host|connection timed out/i.test(stderr)) return new Error('SSH host unreachable.')
  if (/host key verification failed/i.test(stderr)) return new Error('SSH host key verification failed.')
  const phase = [...stderr.matchAll(/SYMPHONAI_STEP:([a-z-]+)/g)].at(-1)?.[1]
  return new Error(phase ? `Server install failed at ${phase}.` : step)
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
  catch (error) { child.kill(); throw new Error('Server install failed at upload.', { cause: error }) }
  finally { clearTimeout(timer) }
}

const install = `
set -eu
umask 077
version="$1"
archive="$2"
digest="$3"
home="$HOME/.symphonai-app"
root="$home/server"
units="$HOME/.config/systemd/user"
mkdir -p "$root" "$home/symphonai" "$units"
cd "$root"
exec 9>.install-lock
flock 9
stage=
trap 'test -z "$stage" || rm -rf -- "$stage"; test -z "$archive" || rm -f -- "$archive"' EXIT
export XDG_RUNTIME_DIR="\${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
export DBUS_SESSION_BUS_ADDRESS="\${DBUS_SESSION_BUS_ADDRESS:-unix:path=$XDG_RUNTIME_DIR/bus}"
step() { printf 'SYMPHONAI_STEP:%s\\n' "$1" >&2; }
if test -n "$archive"; then
  step checksum
  printf '%s  %s\\n' "$digest" "$archive" | sha256sum -c >/dev/null
  stage=$(mktemp -d .install-XXXXXXXX)
  step extract
  tar -xzf "$archive" -C "$stage"
  step native-install
  (cd "$stage/runtime" && PATH="$(pwd)/bin:$PATH" ./bin/pnpm install --ignore-workspace --frozen-lockfile --prod) >&2
  step activate
  if ! test -d "$version"; then mv -T "$stage" "$version"; stage=; fi
  if ! test -e .models-transferred; then
    tmp="$home/symphonai/.incoming-model-rows.tmp"
    cat > "$tmp"
    if test -s "$tmp"; then mv -T "$tmp" "$home/symphonai/.incoming-model-rows.json"; else rm -f "$tmp"; fi
    : > .models-transferred
  fi
  old=$(readlink current || :)
  if test -n "$old" && test "$old" != "$version"; then ln -sfnT "$old" previous; fi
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
if test -n "$archive"; then systemctl --user restart symphonai.service; else systemctl --user start symphonai.service; fi
`

const ready = `
set -eu
root="$HOME/.symphonai-app"
export XDG_RUNTIME_DIR="\${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
export DBUS_SESSION_BUS_ADDRESS="\${DBUS_SESSION_BUS_ADDRESS:-unix:path=$XDG_RUNTIME_DIR/bus}"
for n in $(seq 1 120); do
  if systemctl --user is-active --quiet symphonai.service && test -s "$root/symphonai/server.json"; then
    if "$root/server/current/node" -e 'const x=require(process.argv[1]); if (x.version+"-"+x.commit!==process.argv[2])process.exit(1)' "$root/symphonai/server.json" "$1"; then
      exit 0
    fi
  fi
  sleep 1
done
exit 1
`

const caddyVersion = 'v2.11.9'
const duckDnsVersion = 'v0.5.0'
const installCaddy = `
set -eu
umask 077
root="$HOME/.symphonai-app/caddy"
version="$1"
duckdns="$2"
arch="$3"
mkdir -p "$root"
cd "$root"
exec 9>.install-lock
flock 9
if test -d "$version"; then
  (cd "$version" && sha256sum --status -c caddy.sha256)
  exit
fi
stage=$(mktemp -d .install-XXXXXXXX)
trap 'rm -rf -- "$stage"' EXIT
(
  cd "$stage"
  curl --proto '=https' --proto-redir '=https' --fail --silent --show-error --location \
    --max-time 120 --output caddy \
    "https://caddyserver.com/api/download?os=linux&arch=$arch&version=$version&p=github.com%2Fcaddy-dns%2Fduckdns%40$duckdns"
  chmod 700 caddy
  test "$(./caddy version | cut -d ' ' -f 1)" = "$version"
  ./caddy list-modules --skip-standard --versions | grep -Fx "dns.providers.duckdns $duckdns" >/dev/null
  sha256sum caddy >caddy.sha256
)
mv -T "$stage" "$version"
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
`

export async function readRemoteServer(host: string): Promise<RemoteServer> {
  const raw = await sshRead(host, 'cat "$HOME/.symphonai-app/symphonai/server.json"', 'Server did not start.')
  try {
    const result: RemoteServer = JSON.parse(raw)
    if (!Number.isInteger(result.port) || result.port < 1024 || result.port > 65535 ||
        typeof result.token !== 'string' || !/^[A-Za-z0-9_-]+$/.test(result.token) || !Number.isInteger(result.pid) ||
        !installation.test(result.version + '-' + result.commit) || typeof result.harness !== 'string') throw new Error()
    return result
  } catch { throw new Error('Server did not start with valid connection data.') }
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
    .catch(() => { throw new Error('Server packages are missing. Build them with app:install --servers-only.') })
  const key = version.version + '-' + version.commit
  if (!installation.test(key)) throw new Error('Invalid local server package version.')
  let archive = ''
  let digest = ''
  let rows = ''
  if (!states.includes(key)) {
    progress('Updating server')
    const file = join(folder, platform + '.tar.gz')
    if (!states.includes('models-transferred')) {
      const local = process.env.DSH_HOME || join(homedir(), '.symphonai-app')
      const anchor = packaged && !process.defaultApp ? join(packaged, 'runtime', 'package.json') : import.meta.url
      rows = JSON.stringify(await exportedModelRows(join(local, 'profiles', 'symphonai', 'cordis.patch.yml'), anchor))
    }
    const hash = createHash('sha256')
    for await (const part of createReadStream(file)) hash.update(part)
    digest = hash.digest('hex')
    archive = '.upload-' + randomUUID() + '.tar.gz'
    await upload(sshHost, file, archive)
  }
  const output = await sshRead(sshHost, scriptCommand(install, [key, archive, digest]), 'Server install failed.', rows, 300_000)
  const linger = /^linger:([a-zA-Z0-9_-]+)$/m.exec(output)?.[1]
  if (linger) progress('To keep the server running after logout, run on Ubuntu: sudo loginctl enable-linger ' + linger)
  progress('Starting')
  await sshRead(sshHost, scriptCommand(ready, [key]), 'Server did not start.', undefined, 140_000)
  if (archive) await sshRead(sshHost, scriptCommand(prune, [key]), 'Server install failed at cleanup.')
  if (states.includes('phone-configured')) {
    const arch = platform === 'linux-arm64' ? 'arm64' : 'amd64'
    try { await sshRead(sshHost, scriptCommand(installCaddy, [caddyVersion, duckDnsVersion, arch]), 'Caddy installation failed.', undefined, 130_000) }
    catch { progress('Phone access: Caddy installation or checksum verification failed.') }
  }
}
