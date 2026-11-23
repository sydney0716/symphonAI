import { readFile } from 'node:fs/promises'
import { get } from 'node:https'

const registry = 'https://registry.npmjs.org/@deepseek-ai/dsh'
const numeric = /^(?:0|[1-9]\d*)$/

function parseVersion(value) {
  if (typeof value !== 'string' || value.length > 128) return
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(value)
  if (!match) return
  const pre = match[4]?.split('.') ?? []
  if (pre.some(part => /^\d+$/.test(part) && !numeric.test(part))) return
  return { value, core: match.slice(1, 4).map(BigInt), pre }
}

function compare(a, b) {
  for (const [index, part] of a.core.entries()) {
    if (part !== b.core[index]) return part > b.core[index] ? 1 : -1
  }
  if (!a.pre.length || !b.pre.length) return Number(!a.pre.length) - Number(!b.pre.length)
  for (const [index, left] of a.pre.entries()) {
    const right = b.pre[index]
    if (right === undefined) return 1
    if (left === right) continue
    const leftNumber = numeric.test(left)
    const rightNumber = numeric.test(right)
    if (leftNumber !== rightNumber) return leftNumber ? -1 : 1
    if (leftNumber) return BigInt(left) > BigInt(right) ? 1 : -1
    return left > right ? 1 : -1
  }
  return a.pre.length - b.pre.length
}

async function fetchTags(signal) {
  return new Promise((resolve, reject) => {
    const request = get(registry, { agent: false, signal, headers: { Accept: 'application/vnd.npm.install-v1+json' } }, async response => {
      try {
        if (response.statusCode !== 200) { response.resume(); throw new Error('Registry unavailable.') }
        let bytes = 0
        const chunks = []
        for await (const chunk of response) {
          bytes += chunk.length
          if (bytes > 16 * 1024 * 1024) throw new Error('Registry response too large.')
          chunks.push(chunk)
        }
        const tags = JSON.parse(Buffer.concat(chunks).toString('utf8'))?.['dist-tags']
        if (!tags || typeof tags !== 'object') throw new Error('Registry tags missing.')
        resolve([tags.latest, tags.next])
      } catch (error) { reject(error) }
    })
    request.once('error', reject)
  })
}

const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
const pinned = parseVersion(manifest.devDependencies['@deepseek-ai/dsh'])
let tags
try { tags = await fetchTags(AbortSignal.timeout(5000)) }
catch {
  console.error('Harness update check could not reach the npm registry.')
  process.exitCode = 1
}
if (tags) {
  const latest = tags.map(parseVersion).filter(Boolean).sort(compare).at(-1)
  const notice = latest && compare(latest, pinned) > 0
    ? ` Newer: ${latest.value}. Ask Claude for a move spec.`
    : ''
  console.log(`Harness ${pinned.value} pinned.${notice}`)
}
