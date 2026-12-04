import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { cp, link, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const shell = join(root, 'apps', 'shell')
const name = 'SymphonAI'
const bundleId = 'ai.symphonai.app'
const packager = '@electron/packager@18.3.6'
const archive = 'symphonai-bundle-0.1.0.tgz'
const pnpm = join(shell, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs')
const officialNode = '24.22.2'
const nodeHashes = {
  arm64: '1f5ac075be50bed4780ea3be19a007fda95ea4d527d28d76d0b91de47d915115',
  x64: '6965578fd823e72c1b5387f5ab84cb25368f886e02eb8779e6f0fce6b91c27b7',
}

function command(executable, args, { capture = false, cwd = root } = {}) {
  const result = spawnSync(executable, args, { cwd, encoding: 'utf8', stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${executable} exited with ${result.signal ?? result.status}.`)
  return result.stdout?.trim()
}

const packageCommand = (args, options) => command(process.execPath, [pnpm, ...args], options)
const linuxHashes = {
  arm64: 'eb187837a2230d4047161ac0be008584e16b46f726e9c9490ee35dc6b17d9ba8',
  x64: '48cc0e21e048790e54c0cf5749c2725005313d652651c40b7a21feb9697aaf75',
}

const absent = error => { if (error.code !== 'ENOENT') throw error }

function requireStopped() {
  const check = spawnSync('/usr/bin/pgrep', ['-xq', name], { stdio: 'ignore' })
  if (check.status === 0) throw new Error('Quit SymphonAI first.')
  if (check.error || check.status !== 1) throw new Error('Could not check whether SymphonAI is running.')
}

async function writeRuntimeManifest(runtime, versions) {
  const require = createRequire(join(root, 'package.json'))
  const { load, dump } = createRequire(require.resolve('@deepseek-ai/dsh/package.json'))('js-yaml')
  const lock = load(await readFile(join(root, 'pnpm-lock.yaml'), 'utf8'))
  const { overrides, onlyBuiltDependencies } = load(await readFile(join(root, 'pnpm-workspace.yaml'), 'utf8'))
  const pinned = {
    '@deepseek-ai/dsh': lock.importers['.'].devDependencies['@deepseek-ai/dsh'],
    pnpm: lock.importers['apps/shell'].devDependencies.pnpm,
  }
  const dependencies = { '@deepseek-ai/dsh': versions.dsh, pnpm: versions.pnpm }
  for (const [key, version] of Object.entries(dependencies)) {
    if (pinned[key].specifier !== version) throw new Error(`Refresh the workspace lock for ${key}.`)
  }
  lock.importers = { '.': { dependencies: pinned } }
  await mkdir(runtime)
  await writeFile(join(runtime, 'package.json'), JSON.stringify({
    name: 'symphonai-runtime', private: true, dependencies, pnpm: { overrides, onlyBuiltDependencies },
  }))
  const lockPath = join(runtime, 'pnpm-lock.yaml')
  await writeFile(lockPath, dump(lock, { lineWidth: -1 }))
  return lockPath
}

async function buildRuntime(runtime, versions) {
  const lockPath = await writeRuntimeManifest(runtime, versions)
  const store = dirname(packageCommand(['store', 'path'], { capture: true }))
  packageCommand(['install', '--prod', '--frozen-lockfile', '--ignore-workspace', '--prefer-offline',
    '--config.package-import-method=copy', '--store-dir', store], { cwd: runtime })
  await Promise.all([lockPath, 'node_modules/.modules.yaml', 'node_modules/.pnpm/lock.yaml', 'node_modules/.pnpm-workspace-state-v1.json']
    .map(file => rm(resolve(runtime, file), { force: true })))

  const rootPath = await realpath(runtime)
  async function clean(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isSymbolicLink()) {
        const target = await realpath(path).catch(absent)
        if (target === undefined) { await rm(path); continue }
        const tail = relative(rootPath, target)
        if (tail === '..' || tail.startsWith('..' + sep) || isAbsolute(await readlink(path))) {
          throw new Error(`Runtime dependency is not relocatable: ${entry.name}`)
        }
      } else if (entry.isDirectory()) {
        if (/^(?:test|tests|__tests__)$/.test(entry.name)) await rm(path, { recursive: true })
        else await clean(path)
      } else if (/\.(?:[cm]?ts|tsx|map)$/.test(entry.name)) await rm(path)
    }
  }
  await clean(join(runtime, 'node_modules'))

  const bin = join(runtime, 'bin')
  await mkdir(bin)
  const wrappers = {
    node: `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec "\$(/usr/bin/dirname "$0")/../../../MacOS/SymphonAI" "$@"\n`,
    dsh: `#!/bin/sh\nbin=\$(/usr/bin/dirname "$0")\nexec "$bin/node" "$bin/../node_modules/@deepseek-ai/dsh/lib/bin.js" "$@"\n`,
    pnpm: `#!/bin/sh\nbin=\$(/usr/bin/dirname "$0")\nexec "$bin/node" "$bin/../node_modules/pnpm/bin/pnpm.cjs" "$@"\n`,
  }
  for (const [file, text] of Object.entries(wrappers)) await writeFile(join(bin, file), text, { mode: 0o755 })
}

async function electronZip(version, arch) {
  const cached = join(homedir(), 'Library', 'Caches', 'electron')
  const filename = `electron-v${version}-darwin-${arch}.zip`
  for (const entry of await readdir(cached).catch(absent) ?? []) {
    const directory = join(cached, entry)
    if (await lstat(join(directory, filename)).catch(error => {
      if (error.code !== 'ENOTDIR') return absent(error)
    })) return directory
  }
}

function meetsNodeMinimum(version) {
  const [major, minor] = version.split('.').map(Number)
  return Number.isInteger(minor) && (major > 24 || (major === 24 && minor >= 9))
}

async function chooseNode(runtime, work, arch) {
  const node = join(runtime, 'bin', 'node')
  // The CLI needs its native resolver even when Electron reports a compatible Node semver.
  const probe = spawnSync(node, ['-e', `const load = require('node:module').createRequire(process.argv[1]);
    load('node-addon-require-builtin').requireBuiltin('internal/modules/esm/loader');
    console.log(process.versions.node)`, join(runtime, 'node_modules/@deepseek-ai/dsh/package.json')],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  if (probe.status === 0 && meetsNodeMinimum(probe.stdout.trim())) return 'electron'

  await downloadNode('darwin', arch, nodeHashes[arch], work, node, join(runtime, 'NODE-LICENSE'))
  return 'official'
}

async function downloadNode(platform, arch, expected, work, node, license) {
  const name = `node-v${officialNode}-${platform}-${arch}`
  const archivePath = join(work, name + '.tar.xz')
  command('/usr/bin/curl', ['--fail', '--silent', '--show-error', '--location', '--proto', '=https', '--proto-redir', '=https',
    '--retry', '2', '--output', archivePath, `https://nodejs.org/dist/v${officialNode}/${name}.tar.xz`])
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(archivePath)) hash.update(bytes)
  if (hash.digest('hex') !== expected) throw new Error('The official Node archive did not match its pinned SHA-256.')
  command('/usr/bin/tar', ['-xf', archivePath, '-C', work, `${name}/bin/node`, `${name}/LICENSE`])
  await cp(join(work, name, 'bin', 'node'), node)
  await cp(join(work, name, 'LICENSE'), license)
}

const serverFiles = ['server', 'home-push', 'host-runner', 'home-data', 'model-settings', 'launch-environment',
  'preview-route', 'preview-launches', 'preview-launch-runner', 'preview-static'].map(file => 'lib/' + file + '.js')

async function fileDigest(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

async function contentHash(files) {
  const hash = createHash('sha256')
  for (const [file, path] of [...files].sort(([left], [right]) => left < right ? -1 : left === right ? 0 : 1)) {
    const bytes = await readFile(path)
    hash.update(JSON.stringify([file, bytes.length]) + '\n')
    hash.update(bytes)
  }
  return hash.digest('hex').slice(0, 12)
}

async function packLayer(directory, destination, key) {
  const output = join(destination, key + '.tar.gz')
  const existing = await fileDigest(output).catch(absent)
  if (existing) return { key, digest: existing }
  const temporary = output + '.pending-' + process.pid
  try {
    command('/usr/bin/tar', ['--disable-copyfile', '-czf', temporary, '-C', directory, '.'])
    await link(temporary, output).catch(error => { if (error.code !== 'EEXIST') throw error })
    return { key, digest: await fileDigest(output) }
  } finally { await rm(temporary, { force: true }) }
}

async function buildServerPackages(destination, work, versions, version) {
  const commit = command('/usr/bin/git', ['rev-parse', '--short=12', 'HEAD'], { capture: true })
  const pnpmRoot = await realpath(join(shell, 'node_modules', 'pnpm'))
  const application = join(work, 'bundle-layer')
  const packedBundle = join(root, 'dist', archive)
  const unpackedBundle = join(work, 'unpacked-bundle')
  await Promise.all([mkdir(destination, { recursive: true }), mkdir(join(application, 'lib'), { recursive: true }),
    mkdir(unpackedBundle)])
  command('/usr/bin/tar', ['-xf', packedBundle, '-C', unpackedBundle])
  await writeFile(join(application, 'package.json'), '{"type":"module"}\n')
  await writeFile(join(application, 'server.mjs'), "import './lib/server.js'\n")
  for (const file of serverFiles) await cp(join(shell, file), join(application, file))
  const release = { version, commit, ...versions }
  const files = new Map([...serverFiles, 'server.mjs', 'package.json'].map(file => [file, join(application, file)]))
  for (const entry of await readdir(unpackedBundle, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) {
      const path = join(entry.parentPath, entry.name)
      files.set('bundle/' + relative(unpackedBundle, path), path)
    }
  }
  const content = await contentHash(files)
  const metadata = { ...release, content }
  await cp(packedBundle, join(application, archive))
  const bundle = await packLayer(application, destination, `bundle-${versions.dsh}-${content}`)
  const platforms = {}
  for (const arch of ['x64', 'arm64']) {
    const platform = 'linux-' + arch
    const layer = join(work, platform)
    await mkdir(layer)
    await downloadNode('linux', arch, linuxHashes[arch], work, join(layer, 'node'), join(layer, 'NODE-LICENSE'))
    const runtime = join(layer, 'runtime')
    await writeRuntimeManifest(runtime, versions)
    await mkdir(join(runtime, 'bin'))
    await cp(pnpmRoot, join(layer, 'pnpm'), { recursive: true })
    const wrappers = {
      dsh: `#!/bin/sh\nbin=\$(/usr/bin/dirname "$0")\nexec "$bin/../../node" "$bin/../node_modules/@deepseek-ai/dsh/lib/bin.js" "$@"\n`,
      pnpm: `#!/bin/sh\nbin=\$(/usr/bin/dirname "$0")\nexec "$bin/../../node" "$bin/../../pnpm/bin/pnpm.cjs" "$@"\n`,
      node: `#!/bin/sh\nbin=\$(/usr/bin/dirname "$0")\nexec "$bin/../../node" "$@"\n`,
    }
    for (const [file, body] of Object.entries(wrappers)) await writeFile(join(runtime, 'bin', file), body, { mode: 0o755 })
    const runtimeFiles = ['runtime/package.json', 'runtime/pnpm-lock.yaml', 'runtime/bin/dsh', 'runtime/bin/pnpm', 'runtime/bin/node', 'node']
    const runtimeHash = await contentHash(runtimeFiles.map(file => [file, join(layer, file)]))
    platforms[platform] = await packLayer(layer, destination, `runtime-${versions.dsh}-${platform}-${runtimeHash}`)
  }
  const manifest = join(destination, 'versions.json')
  const staged = manifest + '.pending-' + process.pid
  try {
    await writeFile(staged, JSON.stringify({ ...metadata, bundle, platforms }) + '\n')
    await rename(staged, manifest)
  } finally { await rm(staged, { force: true }) }
}

function trash(path) {
  const output = command('/usr/bin/trash', ['-s', '-v', path], { capture: true })
  return output.match(/" to "(.+)"$/)?.[1]
}

async function install() {
  if (process.platform !== 'darwin') throw new Error('Build and install SymphonAI on a Mac.')
  const { values } = parseArgs({ options: { dest: { type: 'string' }, 'servers-only': { type: 'boolean' } } })
  const destination = values.dest ?? (values['servers-only'] ? join(root, 'dist', 'servers') : '/Applications')
  if (!destination.trim()) throw new Error('Supply an installation directory with --dest.')
  if (!values['servers-only']) requireStopped()
  const dest = resolve(destination)
  const target = join(dest, name + '.app')
  const shellPackage = JSON.parse(await readFile(join(shell, 'package.json'), 'utf8'))
  const rootPackage = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  const versions = { electron: shellPackage.devDependencies.electron, pnpm: shellPackage.devDependencies.pnpm,
    dsh: rootPackage.devDependencies['@deepseek-ai/dsh'] }

  packageCommand(['run', 'pack:bundle'])
  packageCommand(['--filter', '@symphonai/shell', 'run', 'build'])

  const work = await mkdtemp(join(tmpdir(), 'symphonai-app-'))
  let staging
  try {
    if (values['servers-only']) {
      await buildServerPackages(dest, work, versions, shellPackage.version)
      return
    }
    const source = join(work, 'app')
    const output = join(work, 'out')
    await mkdir(source)
    await writeFile(join(source, 'package.json'), JSON.stringify({ name: 'symphonai', productName: name,
      version: shellPackage.version, type: 'module', main: 'lib/main.js' }))
    await cp(join(shell, 'lib'), join(source, 'lib'), { recursive: true,
      filter: path => !/\.(?:[cm]?ts|tsx|map)$/.test(path) })

    const machine = spawnSync('/usr/sbin/sysctl', ['-n', 'hw.optional.arm64'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    const arch = machine.stdout?.trim() === '1' ? 'arm64' : process.arch
    if (!nodeHashes[arch]) throw new Error(`Unsupported Mac architecture: ${arch}`)
    const zip = await electronZip(versions.electron, arch)
    packageCommand(['dlx', packager, source, name, '--platform=darwin', `--arch=${arch}`, `--electron-version=${versions.electron}`,
      `--app-bundle-id=${bundleId}`, `--app-version=${shellPackage.version}`, `--icon=${join(shell, 'build', 'icon.icns')}`,
      `--out=${output}`, '--asar', '--no-prune', ...(zip ? [`--electron-zip-dir=${zip}`] : [])])

    const app = join(output, `${name}-darwin-${arch}`, name + '.app')
    const resources = join(app, 'Contents', 'Resources')
    const runtime = join(resources, 'runtime')
    command('/bin/sh', [join(root, 'apps', 'notch', 'build.sh'), join(work, 'helpers'), arch])
    await cp(join(work, 'helpers', 'SymphonAI Notch.app'), join(app, 'Contents', 'Helpers', 'SymphonAI Notch.app'), { recursive: true })
    await buildServerPackages(join(resources, 'servers'), work, versions, shellPackage.version)
    await buildRuntime(runtime, versions)
    const nodeSource = await chooseNode(runtime, work, arch)
    await cp(join(root, 'dist', archive), join(resources, archive))
    const host = join(resources, 'host')
    await mkdir(host)
    await writeFile(join(host, 'package.json'), '{"type":"module"}\n')
    for (const file of ['preview-route', 'preview-static', 'preview-launches', 'preview-launch-runner', 'launch-environment']) {
      await cp(join(shell, 'lib', file + '.js'), join(host, file + '.js'))
    }

    const bundledNode = join(runtime, 'bin', 'node')
    const node = command(bundledNode, ['-p', 'process.versions.node'], { capture: true })
    if (!meetsNodeMinimum(node)) throw new Error('The bundled Node must be at least 24.9.')
    await writeFile(join(runtime, 'versions.json'), JSON.stringify({ node, nodeSource, ...versions }, null, 2) + '\n')
    command('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', app])
    command('/usr/bin/codesign', ['--verify', '--deep', '--strict', app])

    requireStopped()
    await mkdir(dest, { recursive: true })
    // Stage on the destination filesystem so activation and rollback use rename.
    staging = await mkdtemp(join(dest, '.symphonai-install-'))
    const ready = join(staging, name + '.app')
    command('/usr/bin/ditto', [app, ready])
    command('/usr/bin/codesign', ['--verify', '--deep', '--strict', ready])
    requireStopped()
    const previous = await lstat(target).catch(absent)
    if (previous && !previous.isDirectory()) throw new Error(`The destination is occupied: ${target}`)
    const trashed = previous ? trash(target) : undefined
    try { await rename(ready, target) }
    catch (error) {
      if (trashed) {
        try { await rename(trashed, target) }
        catch { throw new Error(`Installation failed. The previous app is in the Trash at ${trashed}.`) }
      }
      if (previous && !trashed) throw new Error('Installation failed. The previous app is in the Trash.')
      throw error
    }
    console.log(`Installed ${target}`)
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true })
    await rm(work, { recursive: true, force: true })
  }
}

install().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
