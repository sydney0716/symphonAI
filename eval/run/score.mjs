#!/usr/bin/env node
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'
import { fail, lines, optional, options } from './common.mjs'

export async function sessionLogs(directory) {
  const entries = await optional(directory, path => readdir(path, { recursive: true, withFileTypes: true })) ?? []
  const latest = new Map()
  for (const entry of entries) {
    if (!entry.isFile() || !/\.jsonl(?:\.zstd)?$/u.test(entry.name)) continue
    const path = join(entry.parentPath, entry.name)
    const bytes = await readFile(path)
    const text = (path.endsWith('.zstd') ? zstdDecompressSync(bytes) : bytes).toString('utf8')
    const header = JSON.parse(text.split('\n', 1)[0])
    if (header.type !== 'session' || typeof header.id !== 'string') continue
    if (!latest.has(header.id) || latest.get(header.id).header.version < header.version) {
      latest.set(header.id, { path, header, text })
    }
  }
  return [...latest.values()]
}

const commands = /\b(?:vitest|npm\s+test|npm\s+run\s+build|node\s+(?:\.\/)?scripts\/check-[\w.-]+|fit3\.py)\b/u
const exitCode = /(?:^|\n)(?:\[exit code:|Exit code)\s*(-?\d+)/iu
const bashEndMarker = /^(?:\[(?:exit code:|killed by signal:|timed out after |stopped:|still running after )|started background job )/mu
const resultText = value => typeof value === 'string' ? value : (value ?? []).map(part => part.text ?? '').join('\n')

function exitFrom(value) {
  const match = resultText(value).match(exitCode)
  return match ? Number(match[1]) : undefined
}

function bashExitFrom(value) {
  const text = resultText(value)
  const match = text.match(/^\[exit code:\s*(-?\d+)\]$/mu)
  if (match) return Number(match[1])
  if (!bashEndMarker.test(text)) return 0
}

async function commandResults(directory, run) {
  const observed = []
  if (run.arm.startsWith('symphonai-')) {
    const cutoff = Date.parse(run.firstAssessment?.time ?? run.pauses?.find(pause => pause.cause === 'assessment')?.start ?? run.end)
    for (const { header, text } of await sessionLogs(join(directory, 'sessions'))) {
      const events = text.trimEnd().split('\n').slice(1).filter(Boolean).map(row => JSON.parse(row))
      const inherited = header.isSeeded ? events.findLast(event => event.type === 'session/end-seed')?.seq : undefined
      const calls = new Map()
      for (const event of events) {
        if (event.time >= cutoff || (inherited !== undefined && event.seq <= inherited)) continue
        const data = event.data
        if (event.type === 'tool/call' && data.name === 'bash') {
          try {
            const args = JSON.parse(data.arguments)
            calls.set(data.callId, { command: args.command, cwd: args.workdir })
          } catch {}
        } else if (event.type === 'tool/result' && calls.has(data.message?.toolCallId)) {
          observed.push({ ...calls.get(data.message.toolCallId), time: event.time,
            code: bashExitFrom(data.message.content) })
        }
      }
    }
    return observed.sort((a, b) => a.time - b.time)
  }

  const events = await lines(join(directory, 'events.jsonl'))
  const calls = new Map()
  for (const event of events.slice(0, run.firstAssessment?.eventCount ?? events.length)) {
    const item = event.item
    if (event.type === 'item.completed' && item?.type === 'command_execution') {
      observed.push({ command: item.command, cwd: item.cwd, code: item.exit_code })
    }
    if (event.type === 'assistant') {
      for (const block of event.message?.content ?? []) {
        if (block.type === 'tool_use' && block.name === 'Bash') calls.set(block.id, block.input?.command)
      }
    }
    if (event.type === 'user') {
      for (const block of event.message?.content ?? []) {
        if (block.type !== 'tool_result' || !calls.has(block.tool_use_id)) continue
        const code = exitFrom(block.content) ?? (block.is_error === true ? undefined : 0)
        observed.push({ command: calls.get(block.tool_use_id), code })
      }
    }
  }
  return observed
}

async function recovery(directory, run) {
  const succeeded = new Set()
  let failures = 0
  let recovered = 0
  for (const { command, cwd, code } of (await commandResults(directory, run)).reverse()) {
    if (typeof command !== 'string' || !commands.test(command) || !Number.isInteger(code)) continue
    const key = JSON.stringify([cwd, command.trim()])
    if (code === 0) succeeded.add(key)
    else {
      failures++
      if (succeeded.has(key)) recovered++
    }
  }
  return [recovered, failures]
}

const fulfillment = verdict => verdict ? [verdict.pass.length, verdict.pass.length + verdict.fail.length + verdict.error.length] : [0, 0]

async function stage(directory, run, judged) {
  const messages = await lines(join(directory, 'messages.jsonl'))
  const usage = await lines(join(directory, 'usage.jsonl'))
  const cost = await optional(join(directory, 'cost.json'))
  const final = fulfillment(run.verdict?.final)
  const passed = final[1] > 0 && final[0] === final[1]
  const regression = [0, 0]
  if (run.stage === 3) {
    const assessment = (run.correctSent ? await optional(join(directory, 'assessment-2/results.json')) : undefined)
      ?? await optional(join(directory, 'assessment/results.json'))
    for (const [id, result] of Object.entries(assessment?.results ?? {})) {
      if (!/^R[12]\./u.test(id) || result.verify !== 'test' || result.applicable === false ||
          !['pass', 'fail'].includes(result.status)) continue
      regression[1]++
      if (result.status === 'fail') regression[0]++
    }
  }
  const pauseMs = { provider: 0, quota: 0, limit: 0, network: 0 }
  for (const pause of run.pauses ?? []) {
    const kind = ['QUOTA', 'ACCOUNT_QUOTA'].includes(pause.errorCode) ? 'quota' : pause.cause.includes('limit') ? 'limit'
      : pause.cause.startsWith('provider') ? 'provider' : pause.cause.startsWith('network') ? 'network' : undefined
    if (kind) pauseMs[kind] += Math.max(0, Date.parse(pause.end ?? run.end) - Date.parse(pause.start))
  }
  const model = ({ provider, model, effort, reasoningEffort, agentPreset }) =>
    [agentPreset ?? (run.arm.startsWith('symphonai-') ? 'Unspecified role' : 'Leader'),
      provider + '/' + model, effort ?? reasoningEffort].filter(Boolean).join(' ')
  const modelRecords = run.model ? [run.model, ...usage] : usage
  const observedModels = [...new Set(modelRecords.map(model))]
  const coverage = run.cliUsage ? [run.cliUsage.recorded, run.cliUsage.total] : run.arm.startsWith('symphonai-')
    ? [usage.filter(call => call.usage && Object.keys(call.usage).length).length, usage.length] : [0, 0]
  const claim = judged?.['done-claim']
  const trace = judged?.trace
  return {
    arm: run.arm, stage: run.stage, models: observedModels, tools: run.isolation?.check?.versions ?? {},
    active: run.activeMs ?? 0, wall: Date.parse(run.end) - Date.parse(run.start), pauseMs,
    first: fulfillment(run.verdict?.first), final, passed: [Number(passed), Number(final[1] > 0)],
    regression,
    falseAcceptance: claim?.status === 'judged' && run.verdict?.first
      ? [Number(claim.score === 1 && run.verdict.first.fail.length > 0), 1] : [0, 0],
    corrections: messages.filter(message => message.direction === 'user' && message.kind === 'correct').length,
    recovery: await recovery(directory, run),
    blocked: [Number(['timed out', 'blocked'].includes(run.status)), 1],
    review: messages.filter(message => message.direction === 'arm').reduce((sum, message) =>
      sum + (message.text?.match(/\S+/gu)?.length ?? 0), 0),
    trace: trace?.status === 'judged' ? [trace.requirements.length, trace.mandatoryCount] : [0, 0],
    spend: cost?.cost?.total ?? null, coverage, incomplete: !coverage[1] || coverage[0] !== coverage[1],
  }
}

async function judgeIndex(root) {
  const index = new Map()
  for (const file of await readdir(join(root, 'private'))) {
    if (!/^[\da-f-]{36}\.json$/u.test(file)) continue
    const key = await optional(join(root, 'private', file))
    const scores = await optional(join(root, 'scores', file))
    if (!scores || (!scores.trace && !scores['done-claim'])) continue
    const id = [key.arm, key.chain, key.stage].join('/')
    if (index.has(id)) throw new Error('Multiple judged labels for ' + id + '.')
    index.set(id, scores)
  }
  return index
}

const rate = ([numerator, denominator]) => denominator ? numerator + '/' + denominator : 'N/A (' + numerator + '/' + denominator + ')'
const money = value => value === null ? 'N/A' : '$' + value.toFixed(6)
const sum = (rows, key) => rows.reduce((total, row) => total + row[key], 0)
function summarize(rows) {
  const summary = { arm: rows[0].arm, stage: 'Total', models: [...new Set(rows.flatMap(row => row.models))],
    tools: {}, pauseMs: {}, incomplete: rows.some(row => row.incomplete) }
  for (const key of ['active', 'wall', 'corrections', 'review']) summary[key] = sum(rows, key)
  for (const key of ['first', 'final', 'passed', 'regression', 'falseAcceptance', 'recovery', 'blocked', 'trace', 'coverage']) {
    summary[key] = rows.reduce(([n, d], row) => [n + row[key][0], d + row[key][1]], [0, 0])
  }
  for (const row of rows) {
    for (const [name, ms] of Object.entries(row.pauseMs)) summary.pauseMs[name] = (summary.pauseMs[name] ?? 0) + ms
    for (const [name, version] of Object.entries(row.tools)) {
      summary.tools[name] = [...new Set([...(summary.tools[name] ?? []), version])]
    }
  }
  summary.spend = rows.some(row => row.spend === null) ? null : sum(rows, 'spend')
  return summary
}

async function score(results, judge) {
  const judged = await judgeIndex(judge)
  const rows = []
  const chain = join(results, 'chain-1')
  for (const arm of (await readdir(chain, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name).sort()) {
    const group = []
    for (const number of [1, 3]) {
      const directory = join(chain, arm, 'stage-' + number)
      const run = await optional(join(directory, 'run.json'))
      if (!run?.end) continue
      group.push(await stage(directory, run, judged.get([arm, 1, number].join('/'))))
    }
    if (group.length) rows.push(...group, summarize(group))
  }
  if (!rows.length) throw new Error('No ended study stages were found.')
  const header = ['Arm', 'Stage', 'Models and effort by role', 'Tool versions', 'Active ms', 'Wall ms',
    'First fulfillment', 'Final fulfillment', 'Fully passed', 'Regression', 'False acceptance', 'Rework',
    'Autonomous recovery', 'Blocked', 'Provider pause ms', 'Quota pause ms', 'Limit pause ms', 'Network pause ms',
    'Review words', 'Traceability', 'Spend USD', 'Cost per success USD', 'Usage coverage']
  const table = [header, ...rows.map(row => [
    row.arm, row.stage, row.models.join('; ') || 'N/A',
    Object.entries(row.tools).map(([name, version]) => name + ' ' + (Array.isArray(version) ? version.join(' / ') : version)).join('; ') || 'N/A',
    row.active, row.wall, rate(row.first), rate(row.final), rate(row.passed), rate(row.regression), rate(row.falseAcceptance),
    row.corrections, rate(row.recovery), rate(row.blocked), row.pauseMs.provider, row.pauseMs.quota, row.pauseMs.limit,
    row.pauseMs.network, row.review, rate(row.trace), money(row.spend),
    row.passed[0] && row.spend !== null ? money(row.spend / row.passed[0]) : 'N/A',
    rate(row.coverage) + (row.incomplete ? ' incomplete' : ''),
  ])]
  const csv = table.map(row => row.map(cell => '"' + String(cell).replaceAll('"', '""') + '"').join(',')).join('\n') + '\n'
  const md = [table[0], header.map(() => '---'), ...table.slice(1)]
    .map(row => '| ' + row.map(cell => String(cell).replaceAll('|', '\\|').replace(/\r?\n/gu, ' ')).join(' | ') + ' |').join('\n') + '\n'
  await writeFile(join(results, 'results.csv'), csv)
  await writeFile(join(results, 'results.md'), md)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const flags = options(process.argv.slice(2), ['--results', '--judge'])
    if (!flags['--results'] || !flags['--judge']) throw new Error('Use score.mjs --results <runs> --judge <blind-root>.')
    await score(resolve(flags['--results']), resolve(flags['--judge']))
  } catch (error) { fail(error) }
}
