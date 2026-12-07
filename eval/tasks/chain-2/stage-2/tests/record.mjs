import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { outputs } from './behaviour.mjs'

if (process.argv.length !== 3) throw new Error('Pass the pinned Chain 2 snapshot directory.')
const source = resolve(process.argv[2], 'frontend/src/lib/progression.js')
const baseline = outputs(await import(pathToFileURL(source).href))
await writeFile(new URL('./recorded.json', import.meta.url), JSON.stringify(baseline) + '\n')
