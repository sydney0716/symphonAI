import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { get } from 'node:https'
import { dirname } from 'node:path'

const day = 86_400_000
const registry = 'https://registry.npmjs.org/@deepseek-ai/dsh'
const numeric = /^(?:0|[1-9]\d*)$/

function parseVersion(value: unknown) {
  if (typeof value !== 'string' || value.length > 128) return
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(value)
  if (!match) return
  const pre = match[4]?.split('.') ?? []
  if (pre.some(part => /^\d+$/.test(part) && !numeric.test(part))) return
  return { value, core: match.slice(1, 4).map(BigInt), pre }
}

type Version = NonNullable<ReturnType<typeof parseVersion>>

function compare(a: Version, b: Version) {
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

async function fetchTags(signal: AbortSignal): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    const request = get(registry, { agent: false, signal, headers: { Accept: 'application/vnd.npm.install-v1+json' } }, async response => {
      try {
        if (response.statusCode !== 200) { response.resume(); throw new Error('Registry unavailable.') }
        let bytes = 0
        const chunks: Buffer[] = []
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

export async function refreshHarnessUpdates(file: string, pinnedVersion: string, signal: AbortSignal, log: (line: string) => void,
  fetchVersions: typeof fetchTags = fetchTags) {
  const pinned = parseVersion(pinnedVersion)
  if (!pinned) return
  const prior = await readFile(file, 'utf8').then(body => JSON.parse(body) as { checkedAt?: number; tags?: unknown[] }).catch(() => undefined)
  let tags = Array.isArray(prior?.tags) ? prior.tags : []
  let checkedAt = typeof prior?.checkedAt === 'number' ? prior.checkedAt : 0
  const persist = async () => {
    const versions = tags.map(parseVersion).filter((value): value is Version => value !== undefined).sort(compare)
    const latest = versions.at(-1)
    await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    const temporary = file + '.' + randomUUID()
    try {
      await writeFile(temporary, JSON.stringify({ checkedAt, tags: versions.map(version => version.value), pinned: pinned.value,
        available: latest && compare(latest, pinned) > 0 ? latest.value : undefined }), { flag: 'wx', mode: 0o600 })
      await rename(temporary, file)
    } finally { await rm(temporary, { force: true }) }
  }
  if (Date.now() - checkedAt < day) { await persist(); return }
  signal.throwIfAborted()
  checkedAt = Date.now()
  await persist()
  try { tags = await fetchVersions(AbortSignal.any([signal, AbortSignal.timeout(5000)])) }
  catch { if (!signal.aborted) log('Harness update check could not reach the registry.'); return }
  if (!signal.aborted) await persist()
}
