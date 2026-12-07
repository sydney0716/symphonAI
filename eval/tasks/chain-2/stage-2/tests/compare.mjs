import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { outputs } from './behaviour.mjs'

const expected = JSON.parse(await readFile(new URL('./recorded.json', import.meta.url), 'utf8'))
const target = pathToFileURL(resolve(process.cwd(), 'src/lib/progression.ts'))
const actual = outputs(await import(target.href))
assert.deepEqual(Object.keys(actual), Object.keys(expected), 'The progression export list changed.')
for (const name of Object.keys(expected)) {
  assert.deepEqual(actual[name], expected[name], 'Progression output changed for ' + name)
}
