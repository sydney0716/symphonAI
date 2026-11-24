import { copyFile, cp, mkdir, readdir, rm } from 'node:fs/promises'

// Ship the plugin inside the bundle so neither profile links executable code
// to the checkout or to the other profile's node_modules.
const output = new URL('./lib/', import.meta.url)
await mkdir(output, { recursive: true })
for (const file of ['index.js', 'index.d.ts']) {
  await copyFile(new URL(`../plugins/leader/lib/${file}`, import.meta.url), new URL(file, output))
}

// Mirror the published browser factory protocol without depending on the
// monorepo-only tsdown preset. Runtime identities come from Harness's table.
const { build } = await import('esbuild')
const { writeFile } = await import('node:fs/promises')
const platformModules = [
  'react', 'react/jsx-runtime', 'react-dom', 'react-dom/client',
  '@deepseek-ai/cordis', 'zod', '@tanstack/react-virtual',
  '@deepseek-ai/dsh-client-store', '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives', '@deepseek-ai/dsh-client-ui-dockkit',
]
const result = await build({
  entryPoints: [new URL('../plugins/board/src/client/index.tsx', import.meta.url).pathname],
  bundle: true, write: false, format: 'cjs', platform: 'browser', target: 'es2022',
  jsx: 'automatic', external: platformModules, metafile: true,
  define: { 'process.env.NODE_ENV': '"production"' },
})
for (const input of Object.keys(result.metafile.inputs)) {
  if (input.includes('node_modules')) throw new Error(`Board bundle inlined a dependency: ${input}`)
}
for (const output of Object.values(result.metafile.outputs)) {
  for (const dependency of output.imports) {
    if (!dependency.external || !platformModules.includes(dependency.path)) {
      throw new Error(`Board bundle has an unsupported runtime import: ${dependency.path}`)
    }
  }
}
const factory = id => `window.__ModuleLoader__.load({id:${JSON.stringify(id)},factory:(require)=>{\nvar module={exports:{}};var exports=module.exports;\n${result.outputFiles[0].text}\nreturn module.exports;\n}});\n`
await writeFile(new URL('../plugins/board/lib/client.js', import.meta.url), factory('@symphonai/board'))
await writeFile(new URL('./lib/board.client.js', import.meta.url), factory('@symphonai/bundle'))
await rm(new URL('./lib/board.js', import.meta.url), { force: true })
await rm(new URL('./lib/board.d.ts', import.meta.url), { force: true })
await rm(new URL('./lib/board/', import.meta.url), { recursive: true, force: true })
await mkdir(new URL('./lib/board/', import.meta.url), { recursive: true })
for (const file of await readdir(new URL('../plugins/board/lib/', import.meta.url))) {
  if (file.startsWith('tasks.') || file === 'client.js' || !/\.(?:js|d\.ts)$/.test(file)) continue
  await copyFile(new URL(`../plugins/board/lib/${file}`, import.meta.url), new URL(`./lib/board/${file}`, import.meta.url))
}
await copyFile(new URL('../plugins/board/lib/client/index.d.ts', import.meta.url), new URL('./lib/board.client.d.ts', import.meta.url))

await cp(new URL('../plugins/board/lib/mobile/', import.meta.url), new URL('./lib/board/mobile/', import.meta.url), { recursive: true })
