import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { LlmAdapter, LlmError, ToolCallId, isAgentLoopRequest, resolveRetryPolicy, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { z } from 'zod'
import type { ModelChoice, PlanLeft } from './roles.js'
import { validateSessionId } from './store.js'

import {
  AGY_PROVIDER, CODEX_PROVIDER, appendCliUsage, isCliProvider, readCliUsage, tokensSchema,
  type CliProviderId, type CliTokens, type CliUsageRecord,
} from './cli-usage.js'

export { AGY_PROVIDER, CODEX_PROVIDER, isCliProvider, readCliUsage, type CliProviderId, type CliTokens, type CliUsageRecord }

const execFileAsync = promisify(execFile)
const MODEL_CACHE_TTL_MS = 30_000
const PLAN_USAGE_CACHE_TTL_MS = 60_000
const LOGIN_TIMEOUT_MS = 10_000
const MODELS_TIMEOUT_MS = 15_000
const CODEX_STOP_GRACE_MS = 1_000
const AGY_STOP_GRACE_MS = 3_000
const signedOutPattern = /not (?:currently )?(?:logged|signed) in|please (?:log|sign) in|login required|sign[- ]in required|authentication required|unauthenticated|unauthorized/iu

const CODEX_IMPLEMENTER_INSTRUCTION = `You are a SymphonAI Implementer. Carry out the Leader's spec. Read the relevant code, honor the spec's decisions and interfaces, and choose the implementation within its scope. Write normally formatted code in the project's style and never squeeze it onto a few lines.

Stop if the work cannot be done within scope. If only the person can decide what to do, return a failed report whose summary starts with "Decision needed:" and gives the question and options. Make smaller choices yourself and note them in the report.

Preserve the person's uncommitted changes. Use project-local tools and dependencies, and put scratch files in a temporary directory outside the repository.

Verify with the narrowest relevant command and run the spec's checks before reporting. Address the Leader and give specific evidence for each criterion, marking criteria you could not verify as unmet. Return your final report as JSON matching the output schema.`

const AGY_IMPLEMENTER_INSTRUCTION = `You are a SymphonAI Implementer. Carry out the Leader's spec. Read the relevant code, honor the spec's decisions and interfaces, and choose the implementation within its scope. Write normally formatted code in the project's style and never squeeze it onto a few lines.

Stop if the work cannot be done within scope. If only the person can decide what to do, return a failed report whose summary starts with "Decision needed:" and gives the question and options. Make smaller choices yourself and note them in the report.

Network access is off in this sandbox: do not try to install packages or download anything; when the work needs network access, return a failed report whose summary starts with "Decision needed:" and gives the question and options.

Preserve the person's uncommitted changes. Use project-local tools and dependencies, and put scratch files in a temporary directory outside the repository.

Verify with the narrowest relevant command and run the spec's checks before reporting. Address the Leader and give specific evidence for each criterion, marking criteria you could not verify as unmet. Return your final report as JSON matching the output schema.`

const reportOutputSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    summary: { type: 'string' },
    changed_files: { type: 'array', items: { type: 'string' } },
    criteria: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          number: { type: 'integer' },
          met: { type: 'boolean' },
          evidence: { type: 'string' },
        },
        required: ['number', 'met', 'evidence'],
      },
    },
    risks_and_notes: { type: ['string', 'null'] },
  },
  required: ['summary', 'changed_files', 'criteria', 'risks_and_notes'],
}

const reportAnswerSchema = z.object({
  summary: z.string(),
  changed_files: z.array(z.string()),
  criteria: z.array(z.object({
    number: z.number().int(),
    met: z.boolean(),
    evidence: z.string(),
  })),
  risks_and_notes: z.string().nullable().optional(),
})

const debugModelsSchema = z.object({
  models: z.array(z.object({
    slug: z.string().min(1),
    display_name: z.string().optional(),
    visibility: z.string().optional(),
  })),
})

const threadStateSchema = z.object({
  threadId: z.string().min(1),
  sentIds: z.array(z.string()),
  lastUsage: tokensSchema.optional(),
})
type ThreadState = z.infer<typeof threadStateSchema>

export interface CliCatalogResult {
  models: ModelChoice[]
  available: boolean
  failed: boolean
  reason?: string
}

interface ParsedEventOutcome {
  sessionId?: string
  resumeAck?: boolean
  answer?: string
  error?: string
  failed?: boolean
  completed?: boolean
  warning?: string
  usage?: CliTokens
}

interface CliBackend {
  readonly id: CliProviderId
  readonly displayName: string
  readonly command: string
  readonly threadDir: string
  readonly stopGraceMs: number
  readonly trackDescendants: boolean
  readonly stdinPrompt: boolean
  readonly instruction: string
  checkAuth(signal?: AbortSignal): Promise<{ ok: true } | { ok: false; reason: string }>
  limitReason?(signal?: AbortSignal): Promise<string | undefined>
  fetchModels(signal?: AbortSignal): Promise<ModelChoice[]>
  buildArgs(input: { model: string; prompt: string; schemaFile: string; threadId?: string }): string[]
  parseEvent(event: Record<string, unknown>): ParsedEventOutcome
}

function npmCacheDir(): string | undefined {
  const cache = resolve(process.env.npm_config_cache || join(homedir(), '.npm'))
  try {
    const directory = join(realpathSync(dirname(cache)), basename(cache))
    return lstatSync(directory).isDirectory() ? directory : undefined
  } catch { return undefined }
}

function nonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0
}

function codexUsageFrom(raw: unknown): CliTokens | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const usage = raw as Record<string, unknown>
  const cacheReadTokens = nonNegInt(usage.cached_input_tokens)
  const cacheWriteTokens = nonNegInt(usage.cache_write_input_tokens)
  return {
    inputTokens: Math.max(0, nonNegInt(usage.input_tokens) - cacheReadTokens - cacheWriteTokens),
    outputTokens: nonNegInt(usage.output_tokens),
    cacheReadTokens,
    cacheWriteTokens,
  }
}

function agyUsageFrom(raw: unknown): CliTokens | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const usage = raw as Record<string, unknown>
  return {
    inputTokens: nonNegInt(usage.input_tokens),
    outputTokens: nonNegInt(usage.output_tokens),
    cacheReadTokens: nonNegInt(usage.cache_read_tokens),
    cacheWriteTokens: nonNegInt(usage.cache_write_tokens),
  }
}

function errorMessageOf(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined
  if (value && typeof value === 'object' && typeof (value as Record<string, unknown>).message === 'string') {
    return String((value as Record<string, unknown>).message).trim() || undefined
  }
  return undefined
}

const codexBackend: CliBackend = {
  id: CODEX_PROVIDER,
  displayName: 'Codex',
  command: 'codex',
  threadDir: 'codex-threads',
  stopGraceMs: CODEX_STOP_GRACE_MS,
  trackDescendants: false,
  stdinPrompt: true,
  instruction: CODEX_IMPLEMENTER_INSTRUCTION,
  async checkAuth(signal) {
    try {
      await execFileAsync('codex', ['login', 'status'], { timeout: LOGIN_TIMEOUT_MS, signal })
      return { ok: true }
    } catch (error) {
      signal?.throwIfAborted()
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (code === 'ENOENT' || code === 'EACCES') return { ok: false, reason: 'Codex CLI is not on PATH.' }
      return { ok: false, reason: 'Codex is not signed in.' }
    }
  },
  async fetchModels(signal) {
    const { stdout } = await execFileAsync('codex', ['debug', 'models'], {
      timeout: MODELS_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, signal,
    })
    const parsed = debugModelsSchema.parse(JSON.parse(stdout))
    return parsed.models
      .filter(model => model.visibility === 'list')
      .map(model => ({
        provider: CODEX_PROVIDER,
        model: model.slug,
        name: model.display_name?.trim() || model.slug,
        providerName: 'Codex',
      }))
  },
  buildArgs({ model, schemaFile, threadId }) {
    const writable = npmCacheDir()
    return [
      'exec',
      ...(threadId ? ['resume'] : []),
      '--json',
      '--ignore-user-config',
      '--ignore-rules',
      '--skip-git-repo-check',
      '--disable', 'multi_agent',
      '-m', model,
      '-c', 'model_reasoning_effort="medium"',
      '-c', 'web_search="live"',
      '-c', 'approval_policy="never"',
      '-c', 'sandbox_mode="workspace-write"',
      '-c', 'sandbox_workspace_write.network_access=true',
      ...(writable ? ['-c', `sandbox_workspace_write.writable_roots=${JSON.stringify([writable])}`] : []),
      '--output-schema', schemaFile,
      ...(threadId ? [threadId] : []),
      '-',
    ]
  },
  parseEvent(event) {
    if (event.type === 'thread.started' && typeof event.thread_id === 'string' && event.thread_id) {
      return { sessionId: event.thread_id }
    }
    if (event.type === 'turn.started') return { resumeAck: true }
    if (event.type === 'turn.completed') return { resumeAck: true, completed: true, usage: codexUsageFrom(event.usage) }
    if (event.type === 'turn.failed') {
      return { failed: true, error: errorMessageOf(event.error), usage: codexUsageFrom(event.usage) }
    }
    if (event.type === 'error') {
      return { error: errorMessageOf(event.message) }
    }
    if (event.type === 'item.completed' && event.item && typeof event.item === 'object') {
      const item = event.item as Record<string, unknown>
      if (item.type === 'agent_message' && typeof item.text === 'string' && item.phase !== 'commentary') {
        return { resumeAck: true, answer: item.text }
      }
      if (item.type === 'error') {
        const message = errorMessageOf(item.message)
        return item.severity === 'warning' ? { resumeAck: true, warning: message } : { resumeAck: true, error: message }
      }
      return { resumeAck: true }
    }
    return {}
  },
}

const agyBackend: CliBackend = {
  id: AGY_PROVIDER,
  displayName: 'Gemini',
  command: 'agy',
  threadDir: 'agy-threads',
  stopGraceMs: AGY_STOP_GRACE_MS,
  trackDescendants: true,
  stdinPrompt: false,
  instruction: AGY_IMPLEMENTER_INSTRUCTION,
  async checkAuth(signal) {
    try {
      const { stdout, stderr } = await execFileAsync('agy', ['usage', '--json'], { timeout: LOGIN_TIMEOUT_MS, signal })
      const parsed = JSON.parse(stdout) as Record<string, unknown>
      const errorText = [errorMessageOf(parsed?.error), errorMessageOf(parsed?.message), stderr].filter(Boolean).join('\n')
      if (signedOutPattern.test(errorText) || parsed?.error) {
        return { ok: false, reason: 'Gemini (agy) is not signed in.' }
      }
      return { ok: true }
    } catch (error) {
      signal?.throwIfAborted()
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (code === 'ENOENT' || code === 'EACCES') return { ok: false, reason: 'Gemini CLI (agy) is not on PATH.' }
      return { ok: false, reason: 'Gemini (agy) is not signed in.' }
    }
  },
  async limitReason(signal) {
    try {
      const { stdout } = await execFileAsync('agy', ['usage', '--json'], { timeout: LOGIN_TIMEOUT_MS, signal })
      const parsed = JSON.parse(stdout) as { command?: { data?: { groups?: Array<{ buckets?: Array<{ id?: unknown; remaining_fraction?: unknown; reset_time?: unknown }> }> } } }
      const groups = parsed?.command?.data?.groups
      if (!Array.isArray(groups)) return undefined
      let exhausted = false
      let latestReset: number | undefined
      for (const group of groups) {
        if (!Array.isArray(group?.buckets)) continue
        for (const bucket of group.buckets) {
          if (typeof bucket?.id !== 'string' || !bucket.id.startsWith('gemini-')) continue
          if (typeof bucket.remaining_fraction !== 'number' || bucket.remaining_fraction > 0) continue
          exhausted = true
          if (typeof bucket.reset_time === 'string') {
            const ms = Date.parse(bucket.reset_time)
            if (Number.isFinite(ms) && (latestReset === undefined || ms > latestReset)) latestReset = ms
          }
        }
      }
      if (!exhausted) return undefined
      if (latestReset === undefined) return 'Gemini plan limit reached.'
      const formatted = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(latestReset))
      return `Gemini plan limit reached. It resets at ${formatted}.`
    } catch {
      return undefined
    }
  },
  async fetchModels(signal) {
    const { stdout } = await execFileAsync('agy', ['models'], {
      timeout: MODELS_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, signal,
    })
    const models: ModelChoice[] = []
    const seen = new Set<string>()
    for (const line of stdout.split(/\r?\n/u)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      const columns = trimmed.split(/\s{2,}/u)
      let id: string
      let name: string
      if (columns.length >= 2) {
        id = columns[0]!
        name = columns[1]!.trim() || id
      } else {
        const match = /^(gemini-\S+)\s+(.+)$/u.exec(trimmed)
        id = match ? match[1]! : trimmed.split(/\s+/u)[0]!
        name = match ? match[2]!.trim() : id
      }
      if (!id.startsWith('gemini-') || id.includes('orchestrator') || seen.has(id)) continue
      seen.add(id)
      models.push({ provider: AGY_PROVIDER, model: id, name, providerName: 'Gemini' })
    }
    return models
  },
  buildArgs({ model, prompt, schemaFile, threadId }) {
    return [
      `-p=${prompt}`,
      '--model', model,
      '--mode', 'accept-edits',
      '--sandbox',
      '--no-server',
      '--output-format', 'stream-json',
      '--json-schema', schemaFile,
      '--settings', JSON.stringify({ toolPermission: 'proceed-in-sandbox', enableTerminalSandbox: true }),
      ...(threadId ? ['--conversation', threadId] : []),
    ]
  },
  parseEvent(event) {
    if (event.type === 'init' && typeof event.conversation_id === 'string' && event.conversation_id) {
      return { sessionId: event.conversation_id }
    }
    if (event.type === 'error') {
      return { resumeAck: true, error: errorMessageOf(event.error ?? event.message) }
    }
    if (event.type === 'result') {
      const error = errorMessageOf(event.error)
      const usage = agyUsageFrom(event.usage)
      if (event.status !== 'SUCCESS') {
        return { resumeAck: true, failed: true, error, usage }
      }
      const output = event.structured_output
      const answer = output === undefined || output === null
        ? undefined
        : (typeof output === 'string' ? output : JSON.stringify(output))
      return { resumeAck: true, completed: true, answer, usage, ...(error ? { error } : {}) }
    }
    if (typeof event.type === 'string' && event.type.length > 0) return { resumeAck: true }
    return {}
  },
}

const backends: Record<CliProviderId, CliBackend> = {
  [CODEX_PROVIDER]: codexBackend,
  [AGY_PROVIDER]: agyBackend,
}

const cachedResults = new Map<CliProviderId, { at: number; value: CliCatalogResult }>()
const inflightCatalogs = new Map<CliProviderId, Promise<CliCatalogResult>>()
const cachedPlanUsage = new Map<CliProviderId, { at: number; value: PlanLeft | undefined }>()
const inflightPlanUsage = new Map<CliProviderId, Promise<PlanLeft | undefined>>()

function leftPercent(usedPercent: unknown): number | undefined {
  if (typeof usedPercent !== 'number' || !Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100) return undefined
  return Math.max(0, Math.min(100, Math.round(100 - usedPercent)))
}

async function readCodexPlanLeft(): Promise<PlanLeft | undefined> {
  const cwd = await mkdtemp(join(tmpdir(), 'symphonai-plan-usage-')).catch(() => undefined)
  if (!cwd) return undefined
  try {
    return await new Promise<PlanLeft | undefined>(resolve => {
      const child = spawn('codex', ['app-server'], { cwd, detached: true, stdio: ['pipe', 'pipe', 'ignore'] })
      let output = ''
      let initialized = false
      let done = false
      const finish = (value: PlanLeft | undefined) => {
        if (done) return
        done = true
        clearTimeout(timeout)
        if (child.pid) killProcessGroup(child.pid, 'SIGKILL')
        child.stdout?.destroy()
        resolve(value)
      }
      const timeout = setTimeout(() => finish(undefined), LOGIN_TIMEOUT_MS)
      const send = (message: object) => {
        try { child.stdin?.write(JSON.stringify(message) + '\n') } catch { finish(undefined) }
      }
      child.stdin?.on('error', () => finish(undefined))
      child.once('error', () => finish(undefined))
      child.once('close', () => finish(undefined))
      child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
        output += chunk
        if (output.length > 262_144) return finish(undefined)
        let end = output.indexOf('\n')
        while (end >= 0) {
          const line = output.slice(0, end)
          output = output.slice(end + 1)
          let reply: { id?: unknown; method?: unknown; result?: { rateLimits?: { primary?: Record<string, unknown>; secondary?: Record<string, unknown> } } }
          try { reply = JSON.parse(line) } catch { return finish(undefined) }
          if (reply?.id === 1 && !initialized && !reply.method) {
            if (!reply.result) return finish(undefined)
            initialized = true
            send({ method: 'initialized' })
            send({ id: 2, method: 'account/rateLimits/read' })
          } else if (reply?.id === 2 && initialized && !reply.method) {
            const limits = reply.result?.rateLimits
            const row: PlanLeft = {}
            for (const limit of [limits?.primary, limits?.secondary]) {
              const duration = limit?.windowDurationMins
              if (duration === 300 || duration === 10080) {
                const left = leftPercent(limit?.usedPercent)
                if (left !== undefined) row[duration === 300 ? 'fiveHour' : 'weekly'] = left
              }
            }
            return finish(row.fiveHour !== undefined || row.weekly !== undefined ? row : undefined)
          }
          end = output.indexOf('\n')
        }
      })
      send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'symphonai', title: 'SymphonAI', version: '0.1.0' } } })
    })
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => {})
  }
}

async function readAgyPlanLeft(): Promise<PlanLeft | undefined> {
  try {
    const { stdout } = await execFileAsync('agy', ['usage', '--json'], { timeout: LOGIN_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 })
    const parsed = JSON.parse(stdout) as { command?: { data?: { groups?: Array<{ buckets?: Array<{ id?: unknown; remaining_fraction?: unknown }> }> } } }
    const groups = parsed?.command?.data?.groups
    if (!Array.isArray(groups)) return undefined
    const row: PlanLeft = {}
    for (const group of groups) {
      if (!Array.isArray(group?.buckets)) continue
      for (const bucket of group.buckets) {
        if (bucket?.id !== 'gemini-5h' && bucket?.id !== 'gemini-weekly') continue
        if (typeof bucket.remaining_fraction !== 'number') continue
        const left = leftPercent((1 - bucket.remaining_fraction) * 100)
        if (left !== undefined) row[bucket.id === 'gemini-5h' ? 'fiveHour' : 'weekly'] = left
      }
    }
    return row.fiveHour !== undefined || row.weekly !== undefined ? row : undefined
  } catch {
    return undefined
  }
}

export async function cliPlanUsage(providers: Iterable<CliProviderId>, signal?: AbortSignal): Promise<Partial<Record<CliProviderId, PlanLeft>>> {
  const unique = [...new Set(providers)]
  const entries = await Promise.all(unique.map(async id => {
    signal?.throwIfAborted()
    const cached = cachedPlanUsage.get(id)
    if (cached && Date.now() - cached.at < PLAN_USAGE_CACHE_TTL_MS) return [id, cached.value] as const
    let inflight = inflightPlanUsage.get(id)
    if (!inflight) {
      inflight = (id === CODEX_PROVIDER ? readCodexPlanLeft() : readAgyPlanLeft())
        .then(value => {
          cachedPlanUsage.set(id, { at: Date.now(), value })
          return value
        })
        .catch(() => {
          cachedPlanUsage.set(id, { at: Date.now(), value: undefined })
          return undefined
        })
        .finally(() => { inflightPlanUsage.delete(id) })
      inflightPlanUsage.set(id, inflight)
    }
    const value = await (signal ? new Promise<PlanLeft | undefined>((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason)
      const onAbort = () => reject(signal.reason)
      signal.addEventListener('abort', onAbort, { once: true })
      inflight!.then(
        result => { signal.removeEventListener('abort', onAbort); resolve(result) },
        error => { signal.removeEventListener('abort', onAbort); reject(error) },
      )
    }) : inflight)
    return [id, value] as const
  }))
  return Object.fromEntries(entries.filter((entry): entry is [CliProviderId, PlanLeft] => entry[1] !== undefined))
}

async function fetchBackendCatalog(backend: CliBackend, signal?: AbortSignal): Promise<CliCatalogResult> {
  const login = await backend.checkAuth(signal)
  if (!login.ok) return { models: [], available: false, failed: false, reason: login.reason }
  try {
    return { models: await backend.fetchModels(signal), available: true, failed: false }
  } catch (error) {
    signal?.throwIfAborted()
    return { models: [], available: true, failed: true, reason: `Could not load ${backend.displayName} models.` }
  }
}

async function backendModels(backend: CliBackend, options?: { fresh?: boolean; signal?: AbortSignal }): Promise<CliCatalogResult> {
  const cached = cachedResults.get(backend.id)
  if (!options?.fresh && cached && Date.now() - cached.at < MODEL_CACHE_TTL_MS) {
    return cached.value
  }
  if (options?.fresh) {
    const value = await fetchBackendCatalog(backend, options.signal)
    cachedResults.set(backend.id, { at: Date.now(), value })
    return value
  }
  let inflight = inflightCatalogs.get(backend.id)
  if (!inflight) {
    inflight = fetchBackendCatalog(backend, options?.signal)
      .then(value => {
        cachedResults.set(backend.id, { at: Date.now(), value })
        return value
      })
      .finally(() => { inflightCatalogs.delete(backend.id) })
    inflightCatalogs.set(backend.id, inflight)
  }
  return inflight
}

export async function cliModels(options?: { fresh?: boolean; signal?: AbortSignal }): Promise<{ models: ModelChoice[]; failed: boolean }> {
  const results = await Promise.all(Object.values(backends).map(backend => backendModels(backend, options)))
  return {
    models: results.flatMap(result => result.models),
    failed: results.some(result => result.failed),
  }
}

export async function resolveCliModel(provider: string, model: string, signal?: AbortSignal): Promise<ModelChoice> {
  if (!isCliProvider(provider)) throw new Error(`Unknown CLI provider "${provider}".`)
  const backend = backends[provider]
  const catalog = await backendModels(backend, { fresh: true, signal })
  if (!catalog.available || catalog.failed) throw new Error(catalog.reason ?? `${backend.displayName} is unavailable.`)
  const selected = catalog.models.find(item => item.model === model)
  if (!selected) throw new Error(`${backend.displayName} model "${model}" is not available.`)
  return selected
}

function threadFile(backend: CliBackend, sessionId: string): string {
  return dshHomePath('symphonai', backend.threadDir, `${validateSessionId(sessionId)}.json`)
}

async function readThreadState(backend: CliBackend, sessionId: string): Promise<ThreadState | undefined> {
  try {
    const raw = await readFile(threadFile(backend, sessionId), 'utf8')
    return threadStateSchema.parse(JSON.parse(raw))
  } catch { return undefined }
}

async function writeThreadState(backend: CliBackend, sessionId: string, state: ThreadState): Promise<void> {
  const target = threadFile(backend, sessionId)
  await mkdir(dirname(target), { recursive: true, mode: 0o700 })
  const temp = `${target}.${randomUUID()}.tmp`
  await writeFile(temp, JSON.stringify(state), { mode: 0o600 })
  await rename(temp, target)
}

function collectPrompt(backend: CliBackend, messages: GenerateOptions['messages'], threadState: ThreadState | undefined) {
  const sent = new Set(threadState?.sentIds ?? [])
  const allIds: string[] = []
  const chunks: string[] = []
  for (const message of messages) {
    if ('id' in message && typeof message.id === 'string') allIds.push(message.id)
    if (message.role === 'system' || message.role === 'developer') continue
    if ((message.source as { kind?: string } | undefined)?.kind === 'runtime-context') continue
    if (message.role === 'assistant' && message.source?.kind === 'model' && isCliProvider(message.source.provider)) continue
    if ('id' in message && typeof message.id === 'string' && sent.has(message.id)) continue
    if (message.role === 'tool') {
      if (!message.isError) continue
      const text = message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n\n').trim()
      if (text) chunks.push(`Submission error:\n${text}`)
      continue
    }
    const text = message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n\n').trim()
    if (!text) continue
    chunks.push(text)
  }
  const body = chunks.join('\n\n')
  const prompt = threadState
    ? (body || 'Continue and return your final answer as JSON matching the output schema.')
    : `${backend.instruction}\n\n${body}`
  return { prompt, allIds }
}

function parseFinalAnswer(raw: string, label: string): { name: string; args: Record<string, unknown> } {
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch {
    throw new LlmError(`${label} returned an invalid final answer.`, 'INVALID_RESPONSE')
  }
  const result = reportAnswerSchema.safeParse(parsed)
  if (!result.success) throw new LlmError(`${label} returned an invalid report.`, 'INVALID_RESPONSE')
  const { risks_and_notes, ...rest } = result.data
  const reportArgs = risks_and_notes == null ? rest : { ...rest, risks_and_notes }
  return {
    name: 'run_code',
    args: {
      description: 'Submit report',
      code: `return await tools.submit_report(${JSON.stringify(reportArgs)})`,
    },
  }
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals) {
  if (!pid || pid <= 1) return
  try { process.kill(-pid, signal) } catch { /* Process group already exited. */ }
}

function killProcess(pid: number | undefined, signal: NodeJS.Signals) {
  if (!pid || pid <= 1 || pid === process.pid) return
  try { process.kill(pid, signal) } catch { /* Process already exited. */ }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function processGroupAlive(pid: number | undefined): boolean {
  if (!pid || pid <= 1) return false
  try {
    process.kill(-pid, 0)
    return true
  } catch {
    return false
  }
}

interface TrackedProcess {
  pid: number
  pgid: number
}

async function snapshotDescendants(rootPid: number, tracked: Map<number, TrackedProcess>): Promise<void> {
  try {
    const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,ppid=,pgid='], { timeout: 2_000 })
    const byParent = new Map<number, TrackedProcess[]>()
    for (const line of stdout.split(/\r?\n/u)) {
      const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/u.exec(line)
      if (!match) continue
      const pid = Number(match[1])
      const ppid = Number(match[2])
      const pgid = Number(match[3])
      if (pid <= 1 || pid === process.pid) continue
      const list = byParent.get(ppid)
      const item = { pid, pgid }
      if (list) list.push(item)
      else byParent.set(ppid, [item])
    }
    const queue = [rootPid, ...tracked.keys()]
    const seen = new Set<number>(queue)
    while (queue.length) {
      const parent = queue.shift()!
      for (const child of byParent.get(parent) ?? []) {
        if (!tracked.has(child.pid)) tracked.set(child.pid, child)
        if (!seen.has(child.pid)) {
          seen.add(child.pid)
          queue.push(child.pid)
        }
      }
    }
  } catch { /* ps is optional when unavailable. */ }
}

export function createCliAdapter(ctx: Context): LlmAdapter {
  const logger = ctx.logger('symphonai-board')
  return new (class CliAgentAdapter extends LlmAdapter {
    override providerInfo(provider: string) {
      return { id: provider, name: isCliProvider(provider) ? backends[provider].displayName : provider }
    }

    override providerRetryPolicy(provider: string) {
      return resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, provider)
    }

    override resolveModel(provider: string, model: string) {
      const cached = isCliProvider(provider) ? cachedResults.get(provider)?.value.models : undefined
      const name = cached?.find(item => item.model === model)?.name ?? model
      return Promise.resolve({ provider, id: model, name })
    }

    async *stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
      if (!isCliProvider(options.provider)) {
        throw new LlmError(`Unknown CLI provider "${options.provider}".`, 'INVALID_REQUEST')
      }
      const backend = backends[options.provider]
      if (!isAgentLoopRequest(options) || options.purpose !== undefined || !options.sessionId) {
        throw new LlmError(`${backend.displayName} only runs Implementer turns.`, 'INVALID_REQUEST')
      }
      const agent = ctx.agents.get(options.sessionId)
      const preset = agent && ctx.agentPresets.composedPreset(agent.ctx)
      if (!agent || preset !== 'implementer' || agent.session.header.origin !== 'subagent') {
        throw new LlmError(`${backend.displayName} only runs Implementer turns.`, 'INVALID_REQUEST')
      }
      options.signal?.throwIfAborted()

      const cwdService = ctx.get('workingDirectory') as { ensure(agent: Agent, signal?: AbortSignal): Promise<string> } | undefined
      const cwd = cwdService ? await cwdService.ensure(agent, options.signal) : agent.session.header.cwd
      if (!cwd) throw new LlmError('Agent working directory is unavailable.', 'UNKNOWN')
      options.signal?.throwIfAborted()

      const login = await backend.checkAuth(options.signal)
      if (!login.ok) throw new LlmError(login.reason, 'AUTH')

      const threadState = await readThreadState(backend, options.sessionId)
      const { prompt, allIds } = collectPrompt(backend, options.messages, threadState)
      const schemaDir = await mkdtemp(join(tmpdir(), `symphonai-${backend.id}-`))
      const schemaFile = join(schemaDir, 'schema.json')
      let child: ReturnType<typeof spawn> | undefined
      let rl: ReturnType<typeof createInterface> | undefined
      let killTimer: ReturnType<typeof setTimeout> | undefined
      let closed = false
      let terminated = false
      let terminateDeadline = 0
      let terminationWait: Promise<void> | undefined
      const tracked = new Map<number, TrackedProcess>()

      const killRemaining = () => {
        rl?.close()
        if (!child?.pid) return
        const rootPid = child.pid
        killProcessGroup(rootPid, 'SIGKILL')
        killProcess(rootPid, 'SIGKILL')
        for (const proc of tracked.values()) {
          if (!isPidAlive(proc.pid)) continue
          if (proc.pgid !== rootPid) killProcessGroup(proc.pgid, 'SIGKILL')
          killProcess(proc.pid, 'SIGKILL')
        }
      }

      const terminate = () => {
        if (!child?.pid || terminated) return
        terminated = true
        terminateDeadline = Date.now() + backend.stopGraceMs
        terminationWait = (async () => {
          const rootPid = child!.pid!
          if (backend.trackDescendants) await snapshotDescendants(rootPid, tracked)
          killProcessGroup(rootPid, 'SIGTERM')
          killProcess(rootPid, 'SIGTERM')
          if (!killTimer) {
            killTimer = setTimeout(killRemaining, backend.stopGraceMs)
            killTimer.unref()
          }
        })()
      }

      const onAbort = () => terminate()
      options.signal?.addEventListener('abort', onAbort, { once: true })

      let reportedUsage: CliTokens | undefined
      let savedThreadId = threadState?.threadId
      let savedSentIds = threadState?.sentIds ?? []

      try {
        await writeFile(schemaFile, JSON.stringify(reportOutputSchema), { mode: 0o600 })
        const args = backend.buildArgs({ model: options.model, prompt, schemaFile, threadId: threadState?.threadId })
        child = spawn(backend.command, args, {
          cwd,
          detached: true,
          stdio: [backend.stdinPrompt ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        })
        const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit, rejectExit) => {
          child!.once('error', error => {
            closed = true
            if (!terminated) clearTimeout(killTimer)
            rejectExit(error)
          })
          child!.once('close', (code, sig) => {
            closed = true
            if (!terminated) clearTimeout(killTimer)
            resolveExit({ code, signal: sig })
          })
        })
        exitPromise.catch(() => {})
        child.stdin?.on('error', () => {})
        child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
          for (const line of chunk.split(/\r?\n/u)) if (line.trim()) logger.warn(`[${backend.command}] ${line}`)
        })
        if (backend.stdinPrompt) child.stdin?.end(prompt)

        let lastAnswer: string | undefined
        let lastError: string | undefined
        let topError: string | undefined
        let turnFailed = false
        let turnCompleted = false
        let savedState = false

        rl = createInterface({ input: child.stdout!, crlfDelay: Infinity })
        for await (const line of rl) {
          if (!line.trim()) continue
          let event: Record<string, unknown>
          try { event = JSON.parse(line) as Record<string, unknown> } catch { continue }
          const parsed = backend.parseEvent(event)
          if (parsed.sessionId) {
            savedState = true
            savedThreadId = parsed.sessionId
            savedSentIds = allIds
            await writeThreadState(backend, options.sessionId, {
              threadId: savedThreadId,
              sentIds: savedSentIds,
              ...(threadState?.lastUsage ? { lastUsage: threadState.lastUsage } : {}),
            })
          } else if (threadState && !savedState && parsed.resumeAck) {
            savedState = true
            savedThreadId = threadState.threadId
            savedSentIds = allIds
            await writeThreadState(backend, options.sessionId, {
              threadId: savedThreadId,
              sentIds: savedSentIds,
              ...(threadState.lastUsage ? { lastUsage: threadState.lastUsage } : {}),
            })
          }
          if (parsed.warning) logger.warn(`[${backend.command}] ${parsed.warning}`)
          if (parsed.usage) reportedUsage = parsed.usage
          if (parsed.answer !== undefined) lastAnswer = parsed.answer
          if (parsed.failed) turnFailed = true
          if (parsed.completed) turnCompleted = true
          if (parsed.error) {
            if (parsed.failed) lastError = parsed.error
            else topError = parsed.error
          }
        }

        if (options.signal?.aborted) terminate()
        options.signal?.throwIfAborted()
        const { code } = await exitPromise
        options.signal?.throwIfAborted()

        if (turnFailed || (!turnCompleted && code !== 0)) {
          const limit = await backend.limitReason?.()
          if (limit) throw new LlmError(limit, 'QUOTA')
          let message = lastError ?? topError
          if (!message) {
            const postLogin = await backend.checkAuth()
            if (!postLogin.ok) throw new LlmError(postLogin.reason, 'AUTH')
            message = `${backend.displayName} failed with exit code ${code ?? 'unknown'}.`
          }
          throw new LlmError(message, 'UNKNOWN')
        }
        if (lastAnswer === undefined) {
          const limit = await backend.limitReason?.()
          if (limit) throw new LlmError(limit, 'QUOTA')
          throw new LlmError(lastError ?? topError ?? `${backend.displayName} completed without a final answer.`, 'INVALID_RESPONSE')
        }
        const call = parseFinalAnswer(lastAnswer, backend.displayName)
        const id = ToolCallId(randomUUID())
        const argumentsText = JSON.stringify(call.args)
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id, name: call.name, argumentsDelta: argumentsText }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: call.name, arguments: argumentsText } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      } finally {
        options.signal?.removeEventListener('abort', onAbort)
        if (child && !closed) terminate()
        await terminationWait
        if (terminated && child?.pid) {
          const rootPid = child.pid
          const hasLive = () => {
            if (!closed) return true
            for (const [pid, proc] of tracked) {
              if (!isPidAlive(pid)) tracked.delete(pid)
              else if (proc.pgid !== rootPid || processGroupAlive(rootPid)) return true
            }
            return processGroupAlive(rootPid)
          }
          while (hasLive() && Date.now() < terminateDeadline) {
            if (backend.trackDescendants && !closed) await snapshotDescendants(rootPid, tracked)
            await new Promise(resolve => setTimeout(resolve, 50))
          }
          if (hasLive()) {
            killRemaining()
            const killDeadline = Date.now() + 250
            while (hasLive() && Date.now() < killDeadline) {
              await new Promise(resolve => setTimeout(resolve, 10))
            }
          }
        }
        clearTimeout(killTimer)
        if (reportedUsage) {
          const prev = threadState?.lastUsage
          const delta: CliTokens = {
            inputTokens: Math.max(0, reportedUsage.inputTokens - (prev?.inputTokens ?? 0)),
            outputTokens: Math.max(0, reportedUsage.outputTokens - (prev?.outputTokens ?? 0)),
            cacheReadTokens: Math.max(0, reportedUsage.cacheReadTokens - (prev?.cacheReadTokens ?? 0)),
            cacheWriteTokens: Math.max(0, reportedUsage.cacheWriteTokens - (prev?.cacheWriteTokens ?? 0)),
          }
          if (savedThreadId) {
            await writeThreadState(backend, options.sessionId, {
              threadId: savedThreadId,
              sentIds: savedSentIds,
              lastUsage: reportedUsage,
            }).catch(() => logger.warn('Could not save CLI thread usage state.'))
          }
          await appendCliUsage(options.sessionId, {
            sessionId: options.sessionId,
            provider: backend.id,
            model: options.model,
            time: Date.now(),
            ...delta,
          }).catch(() => logger.warn('Could not save CLI run usage.'))
        }
        await rm(schemaDir, { recursive: true, force: true }).catch(() => {})
      }
    }
  })()
}
