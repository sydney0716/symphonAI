import type { SessionId } from '@deepseek-ai/dsh-session'
import { createReadStream, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pipeline } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { parentPort, workerData } from 'node:worker_threads'
import { createZstdDecompress } from 'node:zlib'
import { tokenFields } from './prices.js'
import { priceResolver, type PriceOverride, type Prices } from './usage.js'
import type { UsageOverview, UsageRow } from '../../../apps/shell/src/computer-contract.js'
import { currentLivePrices } from './live-prices.js'

type Tokens = Required<Prices>
export type UsageCall = Tokens & {
  time: number
  source: string
  provider: string
  model: string
  id?: string
  hourWrites?: number
}
export type UsageScan = {
  days: string[]
  zone: string
  cache: string
  api: UsageCall[]
  storedApi: { id: SessionId; path: string }[]
  overrides: readonly PriceOverride[]
}
type Entry = { size: number; mtime: number; calls: UsageCall[] }

const tokens = (inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0): Tokens =>
  ({ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens })
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0

function* files(root: string, names: RegExp, recursive: boolean): Generator<string> {
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(root, entry.name)
    if (entry.isDirectory() && recursive) yield* files(path, names, true)
    if (entry.isFile() && names.test(entry.name)) yield path
  }
}

async function* lines(file: string, noteDamage: () => void) {
  const input = createReadStream(file)
  const stream = file.endsWith('.zst') ? pipeline(input, createZstdDecompress(), () => {}) : input
  let pending = ''
  let damaged = false
  const parse = (line: string) => {
    if (!line.trim()) return
    try {
      const record = JSON.parse(line)
      if (record && typeof record === 'object') return record
    } catch {
      damaged = true
    }
  }
  try {
    for await (const chunk of stream.setEncoding('utf8')) {
      const parts = chunk.split('\n')
      for (const part of parts.slice(0, -1)) {
        const record = parse(pending + part)
        pending = ''
        if (record) yield record
      }
      pending += parts[parts.length - 1]
    }
    const record = parse(pending)
    if (record) yield record
  } catch {
    damaged = true
  } finally {
    if (damaged) noteDamage()
  }
}

async function* claude(file: string, noteDamage: () => void): AsyncGenerator<UsageCall> {
  for await (const line of lines(file, noteDamage)) {
    const message = line.message
    const usage = message?.usage
    const model = message?.model
    const time = Date.parse(line.timestamp)
    if (line.type !== 'assistant' || typeof model !== 'string' || model === '<synthetic>' ||
        typeof message.id !== 'string' || !usage || !Number.isFinite(time)) continue
    const hourWrites = count(usage.cache_creation?.ephemeral_1h_input_tokens)
    yield { time, source: 'Claude', provider: 'anthropic', model, id: JSON.stringify([message.id, line.requestId]),
      ...tokens(count(usage.input_tokens), count(usage.output_tokens), count(usage.cache_read_input_tokens),
        Math.max(count(usage.cache_creation_input_tokens), hourWrites + count(usage.cache_creation?.ephemeral_5m_input_tokens))),
      hourWrites }
  }
}

async function* codex(file: string, noteDamage: () => void): AsyncGenerator<UsageCall> {
  let model = 'Unknown model'
  let previous: string | undefined
  let session = ''
  for await (const line of lines(file, noteDamage)) {
    const payload = line.payload
    if (line.type === 'session_meta' && typeof payload?.id === 'string') session = payload.id
    if (line.type === 'turn_context' && typeof payload?.model === 'string') model = payload.model
    if (line.type !== 'event_msg' || payload?.type !== 'token_count') continue
    const total = payload.info?.total_token_usage
    const last = payload.info?.last_token_usage
    const current = total && JSON.stringify(Object.keys(total).sort().map(key => [key, total[key]]))
    if (current && current === previous) continue
    previous = current
    const time = Date.parse(line.timestamp)
    if (!last || !Number.isFinite(time)) continue
    const read = count(last.cached_input_tokens)
    const write = count(last.cache_write_input_tokens)
    const usage = tokens(Math.max(0, count(last.input_tokens) - read - write), count(last.output_tokens), read, write)
    yield { time, source: 'Codex', provider: 'openai', model, ...usage,
      id: JSON.stringify([session, time, current, usage]) }
  }
}

function protobuf(data: Uint8Array) {
  const fields = new Map<number, number | Uint8Array>()
  let offset = 0
  function varint() {
    let value = 0
    for (let shift = 0; shift <= 63 && offset < data.length; shift += 7) {
      const byte = data[offset++]
      value += (byte & 127) * 2 ** shift
      if (byte < 128) return value
    }
    throw new Error('Invalid protobuf integer')
  }
  while (offset < data.length) {
    const tag = varint()
    const field = Math.floor(tag / 8)
    const wire = tag % 8
    if (!field) throw new Error('Invalid protobuf field')
    if (wire === 0) fields.set(field, varint())
    else if (wire === 2) {
      const size = varint()
      if (size > data.length - offset) throw new Error('Truncated protobuf field')
      fields.set(field, data.subarray(offset, offset + size))
      offset += size
    } else if (wire === 1) offset += 8
    else if (wire === 5) offset += 4
    else throw new Error('Unsupported protobuf field')
    if (offset > data.length) throw new Error('Truncated protobuf field')
  }
  return fields
}

function nested(field: number | Uint8Array | undefined) {
  return field instanceof Uint8Array ? protobuf(field) : undefined
}

function fieldKey(value: number | Uint8Array | undefined) {
  return value instanceof Uint8Array ? Buffer.from(value).toString('hex') : value
}

function* gemini(file: string): Generator<UsageCall> {
  const url = pathToFileURL(file)
  url.searchParams.set('immutable', '1')
  const db = new DatabaseSync(url.href, { readOnly: true })
  try {
    let times: Map<ReturnType<typeof fieldKey>, number> | undefined
    for (const { data } of db.prepare('SELECT data FROM gen_metadata').iterate()) {
      if (!(data instanceof Uint8Array)) continue
      const root = protobuf(data)
      const generation = nested(root.get(1))
      const usage = nested(generation?.get(4))
      const name = generation?.get(19)
      if (!usage || !(name instanceof Uint8Array)) continue
      let seconds = nested(nested(generation?.get(9))?.get(4))?.get(1)
      if (seconds === undefined && root.has(4)) {
        if (!times) {
          times = new Map()
          for (const { metadata } of db.prepare('SELECT metadata FROM steps').iterate()) {
            if (!(metadata instanceof Uint8Array)) continue
            const step = protobuf(metadata)
            const time = nested(step.get(1))?.get(1)
            if (typeof time === 'number' && step.has(12)) times.set(fieldKey(step.get(12)), time)
          }
        }
        seconds = times.get(fieldKey(root.get(4)))
      }
      if (typeof seconds !== 'number' || !Number.isFinite(new Date(seconds * 1000).getTime())) continue
      const model = Buffer.from(name).toString('utf8')
      const base = model.replace(/(?:-(?:n|tiered|low|thinking))+$/, '')
      const provider = base.startsWith('claude-') ? 'anthropic' : /^(?:gpt-|o\d)/.test(base) ? 'openai'
        : base.startsWith('grok-') ? 'xai' : 'google'
      yield { time: seconds * 1000, source: 'Gemini', provider, model,
        ...tokens(count(usage.get(2)), count(usage.get(9)) + count(usage.get(10)), count(usage.get(5))) }
    }
  } finally {
    db.close()
  }
}

async function scan({ cache, storedApi }: UsageScan, port: NonNullable<typeof parentPort>) {
  const note = (message: string) => port.postMessage(message)
  let previous: Record<string, Entry> = {}
  try {
    const saved = JSON.parse(readFileSync(cache, 'utf8'))
    if (saved.version === 1) previous = saved.files
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') note('Could not read usage scan cache.')
  }
  const next: Record<string, Entry> = {}
  const unique = new Map<string, UsageCall>()
  const calls: UsageCall[] = []
  const conversations = new Set<string>()
  let changed = false
  const read = async (file: string, parse: () => Iterable<UsageCall> | AsyncIterable<UsageCall> | Promise<UsageCall[]>) => {
    const { size, mtimeMs: mtime } = statSync(file)
    const saved = previous[file]
    if (saved?.size === size && saved.mtime === mtime) {
      next[file] = saved
    } else {
      const rows: UsageCall[] = []
      for await (const call of await parse()) rows.push(call)
      next[file] = { size, mtime, calls: rows }
      changed = true
    }
    return next[file].calls
  }
  const roots = [
    { path: '.claude/projects', names: /\.jsonl$/, parse: claude },
    { path: '.codex/sessions', names: /\.jsonl(?:\.zst)?$/, parse: codex },
    { path: '.codex/archived_sessions', names: /\.jsonl(?:\.zst)?$/, parse: codex },
    ...['antigravity-cli', 'antigravity-ide', 'antigravity'].map(folder =>
      ({ path: '.gemini/' + folder + '/conversations', names: /\.db$/, parse: gemini })),
  ]
  for (const { path, names, parse } of roots) {
    try {
      for (const file of files(join(homedir(), path), names, parse !== gemini)) {
        const noteDamage = () => note('Skipped damaged usage log data in ' + path + '.')
        try {
          if (parse === gemini) {
            const name = file.slice(file.lastIndexOf('/') + 1)
            if (conversations.has(name)) continue
            for (const call of await read(file, () => parse(file))) calls.push(call)
            conversations.add(name)
          } else {
            for (const call of await read(file, () => parse(file, noteDamage))) {
              const key = call.source + call.id
              const prior = unique.get(key)
              if (!prior || call.source === 'Claude' && call.outputTokens > prior.outputTokens) unique.set(key, call)
            }
          }
        } catch {
          noteDamage()
        }
      }
    } catch {
      note('Could not list usage logs in ' + path + '.')
    }
  }
  for (const { id, path } of storedApi) {
    try {
      const rows = await read(path, () => new Promise<UsageCall[]>((resolve, reject) => {
        port.once('message', (result: UsageCall[] | null) => {
          if (result === null) reject(new Error('Could not project stored session'))
          else resolve(result)
        })
        port.postMessage({ session: id })
      }))
      for (const call of rows) calls.push(call)
    } catch {
      note('Skipped unreadable SymphonAI usage log.')
    }
  }
  if (changed || Object.keys(previous).length !== Object.keys(next).length) {
    try {
      mkdirSync(dirname(cache), { recursive: true, mode: 0o700 })
      writeFileSync(cache + '.pending', JSON.stringify({ version: 1, files: next }), { mode: 0o600 })
      renameSync(cache + '.pending', cache)
    } catch {
      note('Could not write usage scan cache.')
    }
  }
  return calls.concat([...unique.values()])
}

const planNames = new Map([['anthropic', 'Claude'], ['openai', 'Codex'], ['google', 'Gemini']])

async function overview(input: UsageScan, port: NonNullable<typeof parentPort>): Promise<UsageOverview> {
  const { days, zone, api, overrides } = input
  const format = new Intl.DateTimeFormat('sv-SE', { timeZone: zone, dateStyle: 'short' })
  const allowed = new Set(days)
  const price = priceResolver(await currentLivePrices().lookup(), overrides)
  const rows = new Map<string, UsageRow>()
  for (const call of (await scan(input, port)).concat(api)) {
    if (!tokenFields.some(field => call[field])) continue
    const day = format.format(call.time)
    if (!allowed.has(day)) continue
    const { model, provider } = call
    const source = planNames.get(call.source) ?? call.source
    const base = call.source === 'Gemini' ? model.replace(/(?:-(?:n|tiered|low|thinking))+$/, '') : model
    const { prices } = price({ provider, model: base }, call.inputTokens + call.cacheReadTokens + call.cacheWriteTokens)
    const hour = call.hourWrites ?? 0
    let cost: number | null = 0
    for (const field of tokenFields) {
      const amount = call[field] - (field === 'cacheWriteTokens' ? hour : 0)
      if (!amount) continue
      const rate = prices[field]
      if (rate === undefined) {
        cost = null
        break
      }
      cost += amount * rate / 1_000_000
    }
    if (hour && cost !== null) cost = prices.inputTokens === undefined ? null : cost + hour * 2 * prices.inputTokens / 1_000_000
    const key = JSON.stringify([day, source, model])
    const row = rows.get(key) ?? { day, source, model, ...tokens(), cost: null, unknown: false }
    for (const field of tokenFields) row[field] += call[field]
    if (cost === null) row.unknown = true
    else row.cost = (row.cost ?? 0) + cost
    rows.set(key, row)
  }
  return { days, rows: [...rows.values()] }
}

const port = parentPort
if (port) port.postMessage(await overview(workerData as UsageScan, port))
