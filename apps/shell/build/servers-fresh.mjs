import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const version = statSync(join(root, 'dist/servers/versions.json'), { throwIfNoEntry: false })
const archives = (() => {
  try {
    const manifest = JSON.parse(readFileSync(join(root, 'dist/servers/versions.json'), 'utf8'))
    const layers = [manifest.bundle, ...['linux-arm64', 'linux-x64'].map(platform => manifest.platforms[platform])]
    return layers.every(value => /^[\w.-]+$/.test(value.key) && existsSync(join(root, 'dist/servers', value.key + '.tar.gz')))
  } catch { return false }
})()

function changed(path) {
  const info = statSync(path, { throwIfNoEntry: false })
  if (!info) return false
  if (info.isFile()) return info.mtimeMs > version.mtimeMs
  return info.isDirectory() && readdirSync(path, { withFileTypes: true }).some(entry =>
    !entry.isSymbolicLink() && changed(join(path, entry.name)))
}

if (!version || !archives) {
  process.exitCode = 1
} else {
  const sources = ['apps/shell/src', 'apps/shell/build/install.mjs', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']
  for (const plugin of readdirSync(join(root, 'plugins'), { withFileTypes: true })) {
    if (plugin.isDirectory()) sources.push(join('plugins', plugin.name, 'src'))
  }
  for (const entry of readdirSync(join(root, 'bundle'), { withFileTypes: true })) {
    if (entry.name !== 'lib' && entry.name !== 'node_modules') sources.push(join('bundle', entry.name))
  }
  process.exitCode = sources.some(source => changed(join(root, source))) ? 1 : 0
}
