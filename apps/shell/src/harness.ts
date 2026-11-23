import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { defaultHomeName } from './home-data.js'
import { HostRunner } from './host-runner.js'

const repo = fileURLToPath(new URL('../../../', import.meta.url))
const archive = 'symphonai-bundle-0.1.0.tgz'

export class Harness extends HostRunner {
  constructor(resources?: string, userHome = homedir()) {
    const runtime = resources ? join(resources, 'runtime') : undefined
    const bin = runtime ? join(runtime, 'bin') : fileURLToPath(new URL('../node_modules/.bin/', import.meta.url))
    super({
      home: resolve(process.env.DSH_HOME || join(userHome, defaultHomeName)),
      legacy: process.env.DSH_HOME ? undefined : join(userHome, '.dsh'),
      userHome, bin,
      node: runtime ? join(bin, 'node') : 'node',
      cli: runtime ? join(bin, 'dsh') : join(repo, 'node_modules', '.bin', 'dsh'),
      archive: join(resources ?? join(repo, 'dist'), archive),
      plugin: resources ? pathToFileURL(join(resources, 'host', 'preview-route.js')).href : new URL('./preview-route.js', import.meta.url).href,
      anchor: runtime ? join(runtime, 'package.json') : import.meta.url,
      pinned: runtime ? undefined : createRequire(import.meta.url)(join(repo, 'package.json')).devDependencies['@deepseek-ai/dsh'],
      loginEnvironment: !!runtime,
    })
  }
}
