import { join, resolve } from 'node:path'
import { fixtureEnv, track, wait } from './scope.mjs'
import { connect, debuggerAddress, pages } from './screens.mjs'

export async function headless(run, host, executable) {
  const profile = join(run.dir, 'headless')
  const task = track(run, resolve(executable), [
    '--headless', '--force-dark-mode', '--window-size=1400,900', '--no-first-run', '--no-proxy-server',
    '--use-mock-keychain', '--password-store=basic',
    '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
    '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank',
  ], { env: fixtureEnv(run.dir), stdio: 'ignore' })
  const debuggerUrl = await debuggerAddress(profile, task)
  const target = await wait(async () => (await pages(debuggerUrl)).find(page => page.type === 'page'),
    'The headless browser did not create a page.', 10000, task)
  const page = await connect(target)
  run.defer(() => page.close())
  await page.call('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false })
  await page.call('Page.navigate', { url: host.url })
  await wait(() => page.evaluate(`location.origin === ${JSON.stringify(host.origin)} &&
    document.readyState === 'complete' &&
    fetch('/symphonai-fixture/sessions', { redirect: 'error' }).then(response => response.ok)`),
    'The headless browser did not sign in to the fixture host.', 15000, task)
  return { debuggerUrl, target: target.id }
}
