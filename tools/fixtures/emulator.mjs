import { createServer } from 'node:net'
import { once } from 'node:events'
import { constants } from 'node:fs'
import { access, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { command, fixtureEnv, requireSpace, track, wait } from './scope.mjs'

async function available(port = 0) {
  const server = createServer().listen(port, '127.0.0.1')
  try { await once(server, 'listening'); return server.address().port }
  finally { server.close() }
}

async function consolePort() {
  for (let port = 5554; port < 5680; port += 2) {
    try { await available(port); await available(port + 1); return port } catch {}
  }
  throw new Error('No free Android emulator console ports.')
}

export function deviceAt(sdk, adbPort, serial) {
  if (!Number.isInteger(adbPort) || adbPort < 1024 || adbPort > 65535 || adbPort === 5037 || !/^emulator-\d+$/.test(serial)) {
    throw new Error('Use a dedicated fixture ADB port and an emulator serial.')
  }
  const tool = join(sdk, 'platform-tools', 'adb')
  return { sdk, adbPort, serial,
    adb: (...args) => command(tool, ['-H', '127.0.0.1', '-P', String(adbPort), '-s', serial, ...args], { timeout: 60_000 }) }
}

export async function emulator(run, { apk, issuer, image, sdk, avdmanager, javaHome, console, initrd } = {}) {
  await requireSpace()
  if (!apk || !issuer || !image) throw new Error('An installed AOSP image, debug APK and public test issuer are required.')
  const managed = join(homedir(), '.symphonai-app/android-tools')
  sdk = resolve(sdk ?? process.env.ANDROID_HOME ?? join(managed, 'sdk'))
  const manager = avdmanager ?? join(managed, 'sdk/cmdline-tools/22.0/bin/avdmanager')
  const binary = join(sdk, 'emulator/emulator')
  const tool = join(sdk, 'platform-tools/adb')
  await Promise.all([access(binary, constants.X_OK), access(tool, constants.X_OK), access(manager, constants.X_OK),
    access(resolve(apk)), access(resolve(issuer))])
  const avd = join(run.dir, 'avd')
  await mkdir(avd, { recursive: true })
  const port = console ?? await consolePort()
  if (!Number.isInteger(port) || port < 5554 || port > 5680 || port % 2) throw new Error('Use an even Android emulator console port from 5554 through 5680.')
  if (console) { await available(port); await available(port + 1) }
  const adbPort = await available()
  const serial = 'emulator-' + port
  const env = fixtureEnv(run.dir, {
    JAVA_HOME: javaHome ?? process.env.JAVA_HOME ?? join(managed, 'jdk-17.0.21.1+2'),
    ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk, ANDROID_USER_HOME: join(run.dir, 'android'),
    ANDROID_EMULATOR_HOME: join(run.dir, 'android'), ANDROID_AVD_HOME: avd,
    ANDROID_ADB_SERVER_PORT: String(adbPort),
  })
  const name = 'SymphonAI-' + basename(run.dir)
  await command(manager, ['create', 'avd', '--name', name, '--package', image, '--path', join(avd, name + '.avd')], { env, input: 'no\n' })
  const adbServer = track(run, tool, ['-L', 'tcp:127.0.0.1:' + adbPort, 'nodaemon', 'server'], { env, stdio: 'ignore' })
  const device = deviceAt(sdk, adbPort, serial)
  const instance = track(run, binary, ['-avd', name, '-port', String(port), '-no-snapshot', '-no-window', '-no-audio',
    '-gpu', 'swiftshader_indirect', ...(initrd ? ['-qemu', '-initrd', resolve(initrd)] : [])], { env, stdio: 'ignore' })
  await wait(async () => {
    if (adbServer.proc.exitCode !== null) throw new Error()
    return String(await device.adb('shell', 'getprop', 'sys.boot_completed')).trim() === '1'
  }, 'The fixture emulator did not boot.', 120_000, instance)
  await device.adb('root')
  await wait(async () => String(await device.adb('shell', 'id', '-u')).trim() === '0', 'Use a rootable AOSP emulator image.')
  const hash = String(await command('openssl', ['x509', '-in', resolve(issuer), '-subject_hash_old', '-noout'])).trim()
  if (!/^[0-9a-f]{8}$/.test(hash)) throw new Error('Use a PEM test issuer.')
  await device.adb('push', resolve(issuer), '/data/local/tmp/symphonai-fixture.pem')
  const cert = '/data/misc/user/0/cacerts-added/' + hash + '.0'
  await device.adb('shell', 'mkdir -p /data/misc/user/0/cacerts-added && cp /data/local/tmp/symphonai-fixture.pem ' + cert +
    ' && chown system:system ' + cert + ' && chmod 644 ' + cert + ' && restorecon ' + cert)
  await device.adb('install', resolve(apk))
  await device.adb('shell', 'wm', 'dismiss-keyguard')
  return { ...device, closed: instance.closed }
}
