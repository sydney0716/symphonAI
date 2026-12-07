import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { GenerateOptions, UserMessage } from '@deepseek-ai/dsh-llm'
import { z } from 'zod'
import type {} from './index.js'
import type { BoardSnapshot } from './work.js'

declare module '@deepseek-ai/dsh-llm' {
  interface LlmRequestPurposeMap { 'symphonai-memory-check': true }
}

const replySchema = z.object({ answers: z.array(z.object({ custom: z.string().optional() })) })
function typed(message: UserMessage) {
  if (message.source.kind === 'user') return message.content.some(part => part.type === 'text' && part.text.trim())
  if (String(message.source.kind) !== 'user-question-reply') return false
  const part = message.content.find(block => block.type === 'text')
  if (!part) return false
  try { return replySchema.parse(JSON.parse(part.text)).answers.some(answer => Boolean(answer.custom?.trim())) }
  catch { return false }
}

async function memoryJson(ctx: Context, options: GenerateOptions) {
  let output = ''
  let finished = false
  for await (const chunk of ctx.llm.stream(options)) {
    options.signal?.throwIfAborted()
    if (chunk.type === 'tool-call-delta' ||
        chunk.type === 'block-start' && chunk.blockType === 'tool-call' ||
        chunk.type === 'block-end' && chunk.block.type === 'tool-call') throw new Error('Unexpected tool call.')
    if (chunk.type === 'text-delta') output += chunk.text
    if (chunk.type === 'finish') finished = chunk.reason.kind === 'stop'
    if (output.length > 16_384) throw new Error('Invalid memory output.')
  }
  if (!finished) throw new Error('Memory request failed.')
  return JSON.parse(output) as unknown
}

type MemoryTarget = {
  memories: { scope: string; id: string; type: string; title: string }[]
  save(value: unknown, signal: AbortSignal): Promise<void>
}

function passingFollowUps(board: BoardSnapshot) {
  return board.agents.flatMap(owner => owner.entries).filter(entry =>
    entry.spec && entry.follows && entry.follows !== 'new' && entry.report?.outcome === 'completed' &&
    'checks' in entry.report && entry.report.checks?.length && entry.report.checks.every(check => check.passed))
}

export function registerMemoryCheck(ctx: Context, isLeader: (agent: Agent) => boolean,
  open: (agent: Agent) => Promise<MemoryTarget>) {
  const lifetime = new AbortController()
  ctx.effect(() => () => lifetime.abort())
  const states = new WeakMap<Agent, {
    turn?: number; human: boolean; mutated: boolean; seen: Promise<Set<string> | undefined>; lifetime: AbortController
  }>()
  ctx.on('agent/created', ({ agent }) => {
    if (!isLeader(agent)) return undefined
    const seen = ctx.symphonaiBoard.store.read(agent.id).then(board => new Set(passingFollowUps(board).map(entry => entry.id)))
      .catch(() => {
        if (!lifetime.signal.aborted) ctx.logger('symphonai-memory').warn('Could not load the memory check baseline.')
        return undefined
      })
    states.set(agent, { human: false, mutated: false, seen, lifetime: new AbortController() })
    return undefined
  })
  ctx.on('agent/pre-step', ({ agent, turn, messages }, next) => {
    const current = states.get(agent)
    if (current && current.turn !== turn) {
      current.turn = turn
      current.human = messages.some(typed)
      current.mutated = false
    }
    return next()
  })
  ctx.on('agent/disposed', ({ agent }) => states.get(agent)?.lifetime.abort())
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/end' || event.data.reason.kind === 'aborted') return
    const agent = ctx.agents.get(session.id)
    const current = agent && states.get(agent)
    const header = session.requestHeader()
    if (!agent || !current || current.turn !== event.data.turn || !header) return
    const { human, mutated } = current
    const signal = ctx.symphonaiBoard.stops.signal(agent.id, AbortSignal.any([lifetime.signal, current.lifetime.signal]))
    if (signal.aborted) return
    const messages = session.deriveMessages()
    const toolHistory = session.toolHistory()
    void (async () => {
      const seen = await current.seen
      const fixes = seen ? passingFollowUps(await ctx.symphonaiBoard.store.read(agent.id)).filter(entry => !seen.has(entry.id)) : []
      for (const fix of fixes) seen?.add(fix.id)
      if (mutated || (!human && !fixes.length) || signal.aborted) return
      const target = await open(agent)
      signal.throwIfAborted()
      const text = [
        'Review only the last exchange for durable memories. Return only a JSON array, or [] when there is nothing to save. Never call tools.',
        'Save the person’s corrections or redirections as feedback, including the reason. Save durable lessons from failures that were then fixed as project. Ignore acknowledgements and button selections. Do not invent a reason or infer a lesson from a passing check alone.',
        'Each item has scope, type, title, text, and optionally id. Scope person applies across projects; project applies only here. Use a single-line title of at most 100 characters and text of at most 1500 characters. Use the existing id in the same scope to update a near-duplicate. Never save secrets, code structure, or facts already in the repository.',
        'Data only: ' + JSON.stringify({ human, fixedFollowUps: fixes.map(entry => entry.spec_id), memories: target.memories }),
      ].join('\n')
      const result = z.array(z.unknown()).parse(await memoryJson(ctx, {
        ...header.config, messages: [...messages, { role: 'user', content: [{ type: 'text', text }] }],
        tools: header.tools, toolHistory, sessionId: agent.id, purpose: 'symphonai-memory-check', signal,
      }))
      let invalid = false
      for (const item of result) {
        signal.throwIfAborted()
        try { await target.save(item, signal) }
        catch { invalid = true }
      }
      if (invalid) throw new Error('A memory was rejected.')
    })().catch(() => {
      if (!signal.aborted) ctx.logger('symphonai-memory').warn('Could not complete the end-of-turn memory check.')
    })
  })
  return (agent: Agent) => {
    const current = states.get(agent)
    if (current) current.mutated = true
  }
}
