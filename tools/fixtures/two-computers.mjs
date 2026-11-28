import { createRequire } from 'node:module'
import { cp, mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { host, prepareHost, credentialCommand } from './host.mjs'
import { repo, track, wait } from './scope.mjs'
import { debuggerAddress, pages } from './screens.mjs'

const require = createRequire(join(repo, 'apps/shell/package.json'))
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"

export async function twoComputers(run, { defaultDevice = 'mac', providerOrigin, model = false, sessions = [], macRefs, ubuntuRefs, script, notchHelper, windowControl } = {}) {
  if (process.platform !== 'darwin') throw new Error('The Mac Electron fixture requires macOS.')
  if (!['mac', 'ubuntu'].includes(defaultDevice)) throw new Error('Fixture default device must be mac or ubuntu.')
  const remote = await host(run, { dir: join(run.dir, 'ubuntu'), role: 'ubuntu', providerOrigin, model, sessions, script, refs: ubuntuRefs })
  const local = await prepareHost(join(run.dir, 'mac'), { role: 'mac', providerOrigin, model, sessions, script })
  if (macRefs) await credentialCommand(local, '--merge-credentials', { refs: macRefs, replace: [] })
  const profile = join(run.dir, 'electron')
  const stage = join(run.dir, 'stage')
  const appDir = join(stage, 'apps/shell')
  await Promise.all([mkdir(profile), mkdir(appDir, { recursive: true })])
  await cp(join(repo, 'apps/shell/lib'), join(appDir, 'lib'), { recursive: true })
  for (const item of ['package.json', 'node_modules', 'dist', 'apps/shell/node_modules']) await symlink(join(repo, item), join(stage, item))
  await writeFile(join(stage, 'fixture.json'), JSON.stringify({
    ready: join(remote.dir, 'ready.json'), profile, preload: local.env.NODE_OPTIONS, windowControl,
  }), { mode: 0o600 })
  await writeFile(join(stage, 'entry.mjs'), `
    import { app, BrowserWindow } from 'electron'
    import { readFile } from 'node:fs/promises'
    import { RemoteConnection } from './apps/shell/lib/remote-connection.js'
    const config = JSON.parse(await readFile(new URL('./fixture.json', import.meta.url), 'utf8'))
    app.setPath('userData', config.profile)
    process.once('SIGTERM', () => app.quit())
    process.env.NODE_OPTIONS = config.preload
    RemoteConnection.prototype.connect = async function () {
      const ready = JSON.parse(await readFile(config.ready, 'utf8'))
      const url = new URL(ready.url)
      const response = await fetch(url, { redirect: 'manual' })
      const cookie = response.headers.getSetCookie().map(row => row.split(';')[0]).join('; ')
      return { url, cookie, closed: new Promise(() => {}) }
    }
    if (config.windowControl) {
      let applied
      const timer = setInterval(async () => {
        const action = await readFile(config.windowControl, 'utf8').catch(() => undefined)
        const window = BrowserWindow.getAllWindows()[0]
        if (action && action !== applied && window) {
          applied = action
          const focus = () => {
            if (window.isDestroyed()) return
            window.show()
            app.focus({ steal: true })
            window.focus()
          }
          if (action !== 'fullscreen' && window.isFullScreen()) {
            window.once('leave-full-screen', () => setTimeout(focus, 350))
            window.setFullScreen(false)
          } else {
            focus()
            window.setFullScreen(action === 'fullscreen')
          }
        }
      }, 150)
      timer.unref()
    }
    await import('./apps/shell/lib/main.js')
  `)
  const wrapper = join(run.dir, 'ssh-stdio')
  await writeFile(wrapper, `#!/bin/sh
set -eu
option=""

for entry do
  case "$entry" in
    *--credential-names*) option=--credential-names ;;
    *--export-inference*) option=--export-inference ;;
    *--import-hub-state*) option=--import-hub-state ;;
    *--sync-credentials*) option=--sync-credentials ;;
    *--merge-credentials*) option=--merge-credentials ;;
  esac
done
test -n "$option"
export DSH_HOME=${quote(remote.dsh)}
export SYMPHONAI_CREDENTIAL_ANCHOR=${quote(join(repo, 'package.json'))}
unset ELECTRON_RUN_AS_NODE
exec ${quote(process.execPath)} ${quote(join(appDir, 'lib/server.js'))} "$option"
`, { mode: 0o700 })
  const transport = join(appDir, 'lib/remote-install.js')
  const original = await readFile(transport, 'utf8')
  if (!original.includes("'/usr/bin/ssh'")) throw new Error('The fixture stdin seam needs updating.')
  await writeFile(transport, original.replaceAll("'/usr/bin/ssh'", JSON.stringify(wrapper)))
  await writeFile(join(profile, 'computers.json'), JSON.stringify({
    hosts: [{ id: 'fixture-ubuntu', label: 'Fixture Ubuntu' }],
    defaultId: defaultDevice === 'ubuntu' ? 'fixture-ubuntu' : 'local',
  }))
  const sshConfig = join(run.dir, 'ssh-config')
  await writeFile(sshConfig, 'Host fixture-ubuntu\n HostName 127.0.0.1\n Port 1\n IdentityAgent none\n StrictHostKeyChecking yes\n', { mode: 0o600 })
  const task = track(run, require('electron'), [
    '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', '--user-data-dir=' + profile, join(stage, 'entry.mjs'),
  ], { env: { ...local.env, SYMPHONAI_SSH_CONFIG: sshConfig, ...(notchHelper ? { SYMPHONAI_NOTCH_HELPER: notchHelper } : {}) }, stdio: 'ignore' })
  const debuggerUrl = await debuggerAddress(profile, task)
  const targets = () => pages(debuggerUrl)
  await wait(async () => (await targets()).some(target => target.type === 'page' && /^http:\/\/127\.0\.0\.1:\d+/.test(target.url)),
    'Electron did not open a fixture Harness page.', 80_000, task)
  return { local, remote, debuggerUrl, targets, closed: task.closed, async stop() { task.proc.kill('SIGTERM'); await task.closed } }
}
