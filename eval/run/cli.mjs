import { copyFile, mkdir, readFile, readdir, realpath } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { now, optional } from './common.mjs'
import { armProcess } from './isolation/index.mjs'

export function armEnvironment(home) {
  const { PATH, LANG, LC_ALL, TZ, TMPDIR } = process.env
  return Object.fromEntries(Object.entries({
    PATH, LANG, LC_ALL, TZ, TMPDIR, HOME: home, XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local/share'), GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
  }).filter(([, value]) => value !== undefined))
}

export async function signIn(kind, template, home) {
  const folder = kind === 'codex' ? '.codex' : '.claude'
  const file = kind === 'codex' ? 'auth.json' : '.credentials.json'
  await mkdir(join(home, folder), { recursive: true, mode: 0o700 })
  await copyFile(join(template, folder, file), join(home, folder, file)).catch(() => {
    throw new Error('The dedicated sign-in template has no transferable sign-in file.')
  })
}

function cliCommand({ kind, model, effort }, home, cwd, session) {
  if (!model || !effort) throw new Error('Set the CLI model and effort in arms.yaml.')
  if (kind === 'claude') {
    return armProcess('claude', home, cwd,
      ['-p', '--verbose', '--output-format', 'stream-json', '--model', model, '--effort', effort,
        '--dangerously-skip-permissions', '--disallowedTools', 'WebFetch,WebSearch', '--strict-mcp-config',
        ...(session ? ['--resume', session] : [])])
  }
  return armProcess('codex', home, cwd,
    ['exec', ...(session ? ['resume'] : []), '--json', '--ignore-user-config', '--ignore-rules', '-m', model,
      '-c', 'model_reasoning_effort=' + JSON.stringify(effort), '-c', 'web_search="disabled"',
      '-c', 'approval_policy="never"', '-c', 'sandbox_mode="workspace-write"',
      '-c', 'sandbox_workspace_write.network_access=true', ...(session ? [session] : []), '-'])
}

function resetTime(value) {
  if (value == null) return NaN
  if (Number.isFinite(Number(value))) return Number(value) * (Number(value) < 1e12 ? 1000 : 1)
  return Date.parse(value)
}

export function limitFrom(event) {
  const source = event.rate_limit_info ?? event.rate_limits ?? event.error ?? event
  const message = typeof source === 'string' ? source : source.message ?? event.message ?? event.result ?? ''
  const typed = /rate.limit|usage.limit/u.test(source.type ?? source.code ?? '') ||
    event.type === 'rate_limit_event' && ['rejected', 'blocked'].includes(source.status)
  if (!typed && !/usage limit|rate limit|weekly limit|5.hour limit|hit your limit/u.test(String(message).toLowerCase())) return
  if (event.type === 'rate_limit_event' && !['rejected', 'blocked'].includes(source.status)) return
  const kind = source.rateLimitType ?? source.limit_type ?? source.limit ?? message
  const stamp = source.resetsAt ?? source.resets_at ?? source.reset_at ??
    String(message).match(/\b\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2})/u)?.[0]
  const reset = resetTime(stamp)
  return {
    cause: /weekly|seven.day|7.day/u.test(String(kind).toLowerCase()) ? 'weekly limit' : 'usage limit',
    resetAt: Number.isFinite(reset) ? new Date(reset).toISOString() : null,
  }
}

function transientFrom(event) {
  const source = event.error ?? event
  const code = String(source.code ?? source.type ?? '').toUpperCase()
  const status = Number(source.statusCode ?? source.status_code ?? source.status ?? 0)
  if (status >= 400 && status < 500 || /^(?:AUTH_REQUIRED|AUTHENTICATION_ERROR|PERMISSION_DENIED|INVALID_REQUEST_ERROR)$/u.test(code)) return
  const message = typeof source === 'string' ? source
    : [source.message, event.message, event.result, ...(Array.isArray(event.errors) ? event.errors : [])].filter(Boolean).join(' ')
  if (/^(?:EAI_AGAIN|ECONNRESET|ECONNREFUSED|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|UND_ERR_SOCKET)$/u.test(code) ||
      /\b(?:EAI_AGAIN|ECONNRESET|ECONNREFUSED|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT)\b|network (?:connection|error|request)|failed to (?:fetch|connect)|connection (?:reset|refused|closed)|stream disconnected|fetch failed/iu.test(message)) {
    return 'network error'
  }
  if ([500, 502, 503, 504, 529].includes(status) || /^(?:SERVER_ERROR|INTERNAL_SERVER_ERROR|OVERLOADED_ERROR|SERVICE_UNAVAILABLE)$/u.test(code) ||
      /\b(?:HTTP|API Error:|status(?: code)?)\s*[:=]?\s*(?:500|502|503|504|529)\b|server (?:is )?(?:overloaded|unavailable)|provider (?:error|outage)/iu.test(message)) {
    return 'provider error'
  }
}

function tokens(source, mapping) {
  if (!source) return undefined
  return Object.fromEntries(Object.entries(mapping).flatMap(([key, field]) =>
    Number.isSafeInteger(source[field]) && source[field] >= 0 ? [[key, source[field]]] : []))
}

function claudeTokens(source, modelUsage) {
  const usage = tokens(source, {
    inputTokens: 'input_tokens', cacheReadTokens: 'cache_read_input_tokens',
    cacheWriteTokens: 'cache_creation_input_tokens', outputTokens: 'output_tokens', reasoningTokens: 'reasoning_tokens',
  })
  if (!usage) return
  let tiers = tokens(source.cache_creation, {
    cacheWrite5mTokens: 'ephemeral_5m_input_tokens', cacheWrite1hTokens: 'ephemeral_1h_input_tokens',
  })
  if (!tiers && usage.cacheWriteTokens !== undefined && usage.cacheWriteTokens === modelUsage?.cacheCreationInputTokens) {
    tiers = tokens(modelUsage, { cacheWrite5mTokens: 'cacheCreationEphemeral5mInputTokens',
      cacheWrite1hTokens: 'cacheCreationEphemeral1hInputTokens' })
  }
  if (tiers && Object.keys(tiers).length) {
    const classified = (tiers.cacheWrite5mTokens ?? 0) + (tiers.cacheWrite1hTokens ?? 0)
    const remainder = (usage.cacheWriteTokens ?? classified) - classified
    if (remainder >= 0) {
      delete usage.cacheWriteTokens
      if (remainder > 0) usage.cacheWriteTokens = remainder
      Object.assign(usage, tiers)
    }
  }
  return Object.keys(usage).length ? usage : undefined
}

function claudeTurnUsage(defaultModel) {
  const partial = new Map()
  let model = defaultModel
  let total
  return {
    observe(event) {
      if (event.type === 'system' && event.subtype === 'init') model = event.model ?? model
      if (event.type === 'result') {
        const details = event.modelUsage?.[model]
        const usage = claudeTokens(event.usage, details)
        if (usage) total = { model: details?.canonicalModel ?? model, usage, perCall: false }
      }
      if (event.type === 'assistant') {
        const reply = event.message
        if (!event.parent_tool_use_id && reply?.model && reply.model !== '<synthetic>') model = reply.model
        const usage = claudeTokens(reply?.usage)
        if (usage) partial.set(reply.id ?? partial.size, { model: reply.model ?? model, usage })
      }
    },
    calls() { return total ? [total] : [...partial.values()] },
  }
}

export function archivedClaudeUsage(events, model) {
  let turn = claudeTurnUsage(model)
  const calls = []
  const flush = () => {
    calls.push(...turn.calls())
    turn = claudeTurnUsage(model)
  }
  for (const event of events) {
    if (event.type === 'system' && event.subtype === 'init') flush()
    turn.observe(event)
    if (event.type === 'result') flush()
  }
  flush()
  return calls.map(call => ({ provider: 'anthropic', ...call }))
}

function codexTokens(usage) {
  const record = tokens(usage, { inputTokens: 'input_tokens', cacheReadTokens: 'cached_input_tokens',
    cacheWriteTokens: 'cache_write_input_tokens', outputTokens: 'output_tokens', reasoningTokens: 'reasoning_output_tokens' })
  if (!record) return
  if (record.inputTokens !== undefined) record.inputTokens = Math.max(0, record.inputTokens - (record.cacheReadTokens ?? 0))
  if (record.outputTokens !== undefined) record.outputTokens = Math.max(0, record.outputTokens - (record.reasoningTokens ?? 0))
  if (Object.keys(record).length) return record
}

async function codexCalls(home, session, defaultModel) {
  if (!session || !/^[\w-]+$/u.test(session)) return []
  const directory = join(home, '.codex/sessions')
  if (await optional(directory, realpath) !== directory) return []
  const entries = await optional(directory, path => readdir(path, { recursive: true, withFileTypes: true })) ?? []
  const entry = entries.find(entry => entry.isFile() && entry.name.endsWith('-' + session + '.jsonl'))
  if (!entry) return []
  const file = join(entry.parentPath, entry.name)
  if (await optional(file, realpath) !== file) return []
  const contents = await optional(file, path => readFile(path, 'utf8'))
  const calls = []
  let total
  let model = defaultModel
  for (const row of (contents ?? '').split('\n')) {
    let event
    try { event = JSON.parse(row) } catch { continue }
    if (event.type === 'turn_context') model = event.payload?.model ?? defaultModel
    if (event.type !== 'event_msg' || event.payload?.type !== 'token_count') continue
    const { last_token_usage: last, total_token_usage: cumulative } = event.payload.info ?? {}
    const next = cumulative && JSON.stringify(codexTokens(cumulative))
    if (next && next === total) continue
    if (next) total = next
    const usage = codexTokens(last)
    if (!usage || !Number.isFinite(Date.parse(event.timestamp))) continue
    calls.push({ startedAt: event.timestamp, model, usage, perCall: true })
  }
  return calls
}

export async function cliTurn(arm, home, cwd, text, session, { onChild, textOutput, eventOutput, usageOutput, protectedPath }) {
  const previousCalls = arm.kind === 'codex' ? (await codexCalls(home, session, arm.model)).length : 0
  const { program, args, env } = cliCommand(arm, home, cwd, session)
  const child = spawn(program, args, { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
  onChild(child)
  child.stdin.on('error', () => {})
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-4096) })
  child.stdin.end(text)
  const completion = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  })
  completion.catch(() => {})
  let limit, transient, ownCost, failure, leak = false
  const startedAt = now()
  const started = performance.now()
  const calls = new Map()
  const claude = arm.kind === 'claude' ? claudeTurnUsage(arm.model) : undefined
  let turnUsage
  for await (const row of createInterface({ input: child.stdout })) {
    let event
    try { event = JSON.parse(row) } catch { continue }
    await eventOutput?.(row)
    if (event.session_id || event.thread_id) session = event.session_id ?? event.thread_id
    if (['error', 'turn.failed', 'rate_limit_event', 'result'].includes(event.type)) {
      if (event.type === 'rate_limit_event' || event.is_error || ['error', 'turn.failed'].includes(event.type)) {
        const eventLimit = limitFrom(event)
        limit = eventLimit ?? limit
        transient = eventLimit ? undefined : transientFrom(event) ?? (event.type === 'error' ? undefined : transient)
        if (event.is_error || event.type !== 'rate_limit_event') failure = true
      } else if (event.type === 'result') {
        failure = false
        transient = undefined
        limit = undefined
      }
    }
    const item = event.item
    const tool = item?.type === 'command_execution' || item?.type === 'mcp_tool_call' || item?.type === 'file_change'
      ? item : event.message?.content?.filter(block => block.type === 'tool_use')
    const access = JSON.stringify(tool)
    if (access?.includes(protectedPath) || /eval[\\/]+tasks/u.test(access ?? '')) leak = true
    claude?.observe(event)
    if (arm.kind === 'claude' && event.type === 'assistant') {
      if (event.error) transient = transientFrom({ error: event.error, result: event.message?.content?.map(block => block.text ?? '').join(' ') }) ?? transient
      const message = event.message
      for (const block of message?.content ?? []) if (block.type === 'text' && block.text.trim()) await textOutput(block.text)
    }
    if (arm.kind === 'claude' && event.type === 'result' && Number.isFinite(event.total_cost_usd)) ownCost = event.total_cost_usd
    if (arm.kind === 'codex' && event.type === 'item.completed' && item?.type === 'agent_message' && item.text?.trim()) await textOutput(item.text)
    if (arm.kind === 'codex' && event.type === 'turn.completed') {
      failure = false
      transient = undefined
      limit = undefined
      turnUsage = codexTokens(event.usage)
    }
  }
  const code = await completion
  if (arm.kind === 'codex') {
    const records = (await codexCalls(home, session, arm.model)).slice(previousCalls)
    if (records.length) {
      for (const record of records) calls.set(calls.size, record)
    } else if (turnUsage) calls.set(0, { model: arm.model, usage: turnUsage, perCall: false })
  }
  for (const call of claude?.calls() ?? calls.values()) await usageOutput({
    startedAt, ...(call.perCall === true ? {} : { durationMs: performance.now() - started }),
    provider: arm.kind === 'claude' ? 'anthropic' : 'openai',
    reasoningEffort: arm.effort, purpose: 'agent-loop', sessionId: session,
    outcome: failure || code ? 'error' : 'completed', ...call,
  })
  const failed = failure || code !== 0
  if (failed && !failure && !limit && !transient) transient = transientFrom({ message: stderr })
  return { session, limit, transient: !limit && failed ? transient : undefined,
    ownCost, leak, blocked: !limit && failed }
}
