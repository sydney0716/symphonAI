#!/usr/bin/env node
import { readdir, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fail, here, json, lines, optional, options, readJSON, yaml } from './common.mjs'
import { archivedClaudeUsage } from './cli.mjs'

const kinds = {
  inputTokens: 'input', cacheReadTokens: 'cacheRead', cacheWriteTokens: 'cacheWrite',
  cacheWrite5mTokens: 'cacheWrite', cacheWrite1hTokens: 'cacheWrite',
  outputTokens: 'output', reasoningTokens: 'reasoning',
}
const empty = () => Object.fromEntries([...Object.values(kinds), 'total'].map(kind => [kind, 0]))

function add(into, values) {
  for (const kind of Object.keys(into)) into[kind] += values[kind]
}

async function ledgers(directory) {
  const found = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) found.push(...await ledgers(path))
    if (entry.isFile() && entry.name === 'usage.jsonl') found.push(path)
  }
  return found
}

export async function price(root, tableFile, destination) {
  const entries = await yaml(tableFile)
  const index = new Map()
  for (const entry of entries.filter(row => row.provider && row.model)) {
    const key = entry.provider + '/' + entry.model
    if (index.has(key)) throw new Error('Duplicate price for ' + key)
    index.set(key, entry)
  }
  const files = await ledgers(root)
  if (!files.length) throw new Error('No usage.jsonl was found.')
  const summary = { currency: 'USD', stages: [], arms: {}, chains: {}, total: empty() }
  for (const file of files.sort()) {
    const directory = dirname(file)
    const run = await optional(join(directory, 'run.json'), readJSON)
    if (!run?.arm || !run.chain || !run.stage) throw new Error('Missing stage metadata in ' + directory)
    const cost = empty()
    let peakCalls = 0
    let longContextCalls = 0
    let turnTotals = 0
    let outputTokens = 0
    const ledger = await lines(file)
    const replay = run.arm === 'claude-code' ? archivedClaudeUsage(await lines(join(directory, 'events.jsonl')),
      ledger.find(call => call.model && call.model !== '<synthetic>')?.model) : []
    const calls = (replay.length ? replay : ledger).filter(call => call.model !== '<synthetic>' ||
      Object.values(call.usage ?? {}).some(count => count != null && count !== 0))
    for (const call of calls) {
      const key = call.provider + '/' + call.model
      const entry = index.get(key)
      if (!entry) throw new Error('Missing price for ' + key)
      if (!entry.date || !entry.source) throw new Error('Missing price date or source for ' + key)
      const time = new Date(call.startedAt)
      if (entry.peak && !Number.isFinite(time.getTime())) throw new Error('Missing valid call time for ' + key)
      const peak = entry.peak?.weekdays.includes(time.getUTCDay()) &&
        entry.peak.ranges.some(([start, end]) => time.getUTCHours() >= start && time.getUTCHours() < end)
      const total = call.perCall === false
      const input = ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'cacheWrite5mTokens', 'cacheWrite1hTokens']
        .reduce((sum, field) => sum + (call.usage?.[field] ?? 0), 0)
      const long = !total && entry.longContext && input > entry.longContext.threshold
      if (peak) peakCalls++
      if (long) longContextCalls++
      if (total) turnTotals++
      const rates = peak ? entry.peak : entry
      for (const [field, count] of Object.entries(call.usage ?? {})) {
        if (field === 'totalTokens' || count == null) continue
        const kind = kinds[field]
        const rate = field === 'cacheWrite1hTokens' ? rates.cacheWrite1h
          : kind === 'reasoning' ? rates.reasoning ?? rates.output : rates[kind]
        if (!kind || !Number.isFinite(rate) || rate < 0) throw new Error('Missing ' + field + ' price for ' + key)
        if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid ' + field + ' count for ' + key)
        const multipliers = entry.longContext?.multipliers
        const factor = long ? (kind === 'reasoning' ? multipliers?.reasoning ?? multipliers?.output : multipliers?.[kind]) : 1
        if (!Number.isFinite(factor) || factor < 0) throw new Error('Missing ' + field + ' long-context multiplier for ' + key)
        const value = count * rate * factor / 1_000_000
        if (kind === 'output') outputTokens += count
        cost[kind] += value
        cost.total += value
      }
    }
    summary.stages.push({ chain: run.chain, arm: run.arm, stage: run.stage, status: run.status,
      calls: calls.length, peakCalls, longContextCalls, turnTotals, outputTokens, cost,
      ...(run.reportedCostUSD === undefined ? {} : { reportedCostUSD: run.reportedCostUSD }) })
    add(summary.arms[run.arm] ??= empty(), cost)
    add(summary.chains[run.chain] ??= empty(), cost)
    add(summary.total, cost)
  }
  for (const [i, item] of summary.stages.entries()) await json(join(dirname(files[i]), 'cost.json'), item)
  await json(destination, summary)
  return summary
}

try {
  const flags = options(process.argv.slice(2), ['--results', '--prices', '--out'])
  if (!flags['--results']) throw new Error('Use price.mjs --results <stage-or-tree> [--prices <table>] [--out <summary>].')
  const root = resolve(flags['--results'])
  if (!(await stat(root)).isDirectory()) throw new Error('Choose a results directory.')
  await price(root, resolve(flags['--prices'] ?? join(here, 'prices.yaml')), resolve(flags['--out'] ?? join(root, 'cost-summary.json')))
} catch (error) { fail(error) }
