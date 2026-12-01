#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { resolve } from 'node:path'
import { clean, scope } from './scope.mjs'
import { providers } from './providers.mjs'
import { host } from './host.mjs'
import { headless } from './headless.mjs'
import { twoComputers } from './two-computers.mjs'
import { cleanDocker, ubuntu } from './ubuntu.mjs'
import { deviceAt, emulator } from './emulator.mjs'
import { connect, electronScreens, emulatorScreens, pages } from './screens.mjs'

const names = 'host | two-computers | providers | ubuntu | emulator | screens | clean'
const options = {
  host: { role: { type: 'string' }, model: { type: 'boolean' }, session: { type: 'string', multiple: true }, providers: { type: 'string' }, headless: { type: 'string' } },
  'two-computers': { default: { type: 'string' }, model: { type: 'boolean' }, session: { type: 'string', multiple: true }, providers: { type: 'string' } },
  providers: { deepseek: { type: 'string' }, moonshot: { type: 'string' }, port: { type: 'string' } },
  ubuntu: { relay: { type: 'boolean' } },
  emulator: Object.fromEntries(['apk', 'issuer', 'sdk', 'image', 'avdmanager', 'java-home', 'console', 'initrd'].map(key => [key, { type: 'string' }])),
  screens: { ...Object.fromEntries(['debugger', 'target', 'sdk', 'adb-port', 'emulator', 'out'].map(key => [key, { type: 'string' }])), 'dark-only': { type: 'boolean' } },
  clean: {},
}

function shutdownSignal() {
  let stop
  const stopped = new Promise(resolve => {
    const keepAlive = setInterval(() => {}, 60_000)
    stop = () => {
      clearInterval(keepAlive)
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
      resolve()
    }
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
  })
  return { stopped, stop }
}

async function main([name, ...args]) {
  if (!name || name === '--help') { console.log('tools/fixtures/index.mjs ' + names); return }
  if (!Object.hasOwn(options, name)) throw new Error('Choose one fixture block.')
  const { values } = parseArgs({ args, options: options[name] })
  if (name === 'clean') { await clean(cleanDocker); return }
  if (name === 'screens') {
    if (!values.out) throw new Error('Choose a screenshot output prefix with --out.')
    if (values.debugger) {
      const targets = (await pages(values.debugger)).filter(target => target.type === 'page')
      const target = values.target ? targets.find(row => row.id === values.target) : targets[0]
      if (!target) throw new Error('No matching browser debugger target.')
      const page = await connect(target)
      try { await electronScreens(page, resolve(values.out), { darkOnly: values['dark-only'] }) } finally { page.close() }
    } else {
      if (!values.sdk || !values.emulator) throw new Error('Give the fixture --sdk, --emulator and --adb-port.')
      await emulatorScreens(deviceAt(resolve(values.sdk), Number(values['adb-port']), values.emulator), resolve(values.out))
    }
    return
  }

  const run = await scope(name)
  const shutdown = shutdownSignal()
  try {
    const hostOptions = { model: values.model, sessions: values.session, providerOrigin: values.providers }
    let info
    if (name === 'host') {
      const started = await host(run, { ...hostOptions, role: values.role })
      info = { origin: started.origin, sessions: started.sessions, profile: started.dsh, admission: started.url }
      if (values.headless) {
        const browser = await headless(run, started, values.headless)
        info = { ...info, debugger: browser.debuggerUrl, target: browser.target }
      }
    } else if (name === 'two-computers') {
      const pair = await twoComputers(run, { ...hostOptions, defaultDevice: values.default })
      info = { debugger: pair.debuggerUrl, macProfile: pair.local.dsh, ubuntuProfile: pair.remote.dsh }
    } else if (name === 'providers') {
      const started = await providers(run, Object.fromEntries(Object.entries(values).map(([key, number]) => [key, Number(number)])))
      info = { origin: started.origin }
    } else if (name === 'ubuntu') {
      const { host, relay } = await ubuntu(run, values)
      const publicInfo = machine => ({ name: machine.name, sshPort: machine.sshPort, sshUser: 'fixture',
        identityFile: machine.identity, httpsPort: machine.httpsPort, issuer: machine.issuer })
      info = { host: publicInfo(host), ...(relay ? { relay: publicInfo(relay) } : {}) }
    } else {
      const device = await emulator(run, { ...values, javaHome: values['java-home'], console: values.console === undefined ? undefined : Number(values.console) })
      info = { sdk: device.sdk, adbPort: device.adbPort, serial: device.serial }
    }
    console.log(JSON.stringify({ ...info, directory: run.dir }))
    await shutdown.stopped
  } finally {
    shutdown.stop()
    await run.close()
  }
}

try { await main(process.argv.slice(2)) }
catch (error) { console.error(error.message); process.exitCode = 1 }
