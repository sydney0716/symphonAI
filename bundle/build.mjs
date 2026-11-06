import { copyFile, mkdir } from 'node:fs/promises'

// Ship the plugin inside the bundle so neither profile links executable code
// to the checkout or to the other profile's node_modules.
const output = new URL('./lib/', import.meta.url)
await mkdir(output, { recursive: true })
for (const file of ['index.js', 'index.d.ts']) {
  await copyFile(new URL(`../plugins/leader/lib/${file}`, import.meta.url), new URL(file, output))
}
