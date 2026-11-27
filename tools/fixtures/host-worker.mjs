import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const { root, dir } = JSON.parse(await readFile(process.argv[2], 'utf8'))
const { Harness } = await import(pathToFileURL(join(root, 'apps/shell/lib/harness.js')).href)
const host = new Harness(undefined, process.env.HOME)
let stopping
const stop = () => {
  stopping ??= host.dispose()
  return stopping
}
process.once('SIGTERM', () => { void stop() })
process.once('SIGINT', () => { void stop() })
try {
  const started = await host.start()
  if (!stopping) {
    const admission = await fetch(started.url, { redirect: 'manual' })
    const cookie = admission.headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
    if (!cookie) throw new Error('Fixture host did not grant a session.')
    const seeded = await fetch(new URL('/symphonai-fixture/sessions', started.url), { headers: { Cookie: cookie } })
    if (!seeded.ok) throw new Error('Fixture session setup failed.')
    const sessions = await seeded.json()
    await writeFile(join(dir, 'ready.json'), JSON.stringify({ url: started.url, cookie, sessions }), { mode: 0o600 })
    await started.exited
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
} finally {
  await stop()
}
