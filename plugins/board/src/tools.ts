import { randomUUID } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-llm/message'
import type {} from './index.js'
import { phaseName } from './roadmap.js'
import { registerReads } from './read-work.js'
import { readableToolInput, validateSizes } from './limits.js'
import { requestFor, specMessageText, leanReport, recordDelivery, effectiveSpec, sendWorkNotice, consumeWorkNotice, batchFor } from './messages.js'
import { registerStops } from './stops.js'
import { registerCancellation } from './recovery.js'
import { checkTree, registerPhaseRunDecisions } from './decisions.js'
import { registerProposals } from './propose-plan.js'
import { resolveDraft } from './plans.js'
import { registerWaitWork } from './wait-work.js'
import { completedCompaction } from './compaction.js'
import { sameModel, slotNumber, type SlotModel, type SlotModels } from './roles.js'
import { isCliProvider } from './cli-agent.js'
import { parseSpec, completeReport, createCheckRunner, unfinishedChecks, withChecks, nextSpecId, firstLine, isPhaseSpec, phaseRunFor, workAgents, type Entry } from './work.js'

declare module '@deepseek-ai/dsh-llm/message' {
  interface MessageSourceMap { 'symphonai-report-nudge': { kind: 'symphonai-report-nudge' } }
  interface MessageSourceMap { 'symphonai-spec-restored': { kind: 'symphonai-spec-restored' } }
}
export const name = 'symphonai-work-tools'
export const inject = ['tools', 'agentPresets', 'symphonaiBoard', 'subagents', 'symphonaiRouting', 'agents', 'shell', 'workingDirectory', 'shellEnv', 'sessionQuery']
export interface Config { role: 'leader' | 'implementer' }
const output = { schema: { type: 'json' as const }, render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }] }
const resultItems = (flag: 'met') => ({
  type: 'object' as const,
  additionalProperties: false,
  properties: {
    number: { type: 'integer' as const, required: true as const, description: 'The 1-based number from the spec.' },
    [flag]: { type: 'boolean' as const, required: true as const },
    evidence: {
      type: 'string' as const,
      required: true as const,
      description: 'Evidence for this result.',
    },
  },
})
const field = (required = false) => ({ type: 'string' as const, ...(required ? { required: true as const } : {}) })
const latestSpec = (entries: readonly Entry[]) => entries.findLast(entry => entry.spec !== undefined && entry.error === undefined)

function watchDeliveredTurn(ctx: Context, childId: Agent['id']) {
  type Outcome = Pick<Entry, 'stop_reason' | 'unformatted' | 'error'>
  const claims = new Map<string, { session: Agent['session']; turn: number }>()
  const early = new Map<string, Outcome>()
  let resolveOutcome!: (outcome: Outcome) => void
  const result = new Promise<Outcome>(resolve => { resolveOutcome = resolve })
  let delivered: string | undefined
  const settle = (id: string, outcome: Outcome) => {
    if (delivered === undefined) early.set(id, outcome)
    else if (delivered === id) {
      dispose()
      resolveOutcome(outcome)
    }
  }
  // A restored child can claim and finish the message before sendMessage returns its ID.
  const listeners = [
    ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
      if (agent.id === childId && (delivered === undefined || delivered === message.id))
        claims.set(message.id, { session: agent.session, turn })
    }, { global: true }),
    ctx.on('session/event', (session, event) => {
      if (session.id !== childId || event.type !== 'turn/end') return
      for (const [id, claim] of claims) {
        if (claim.session !== session || claim.turn !== event.data.turn) continue
        claims.delete(id)
        const { kind } = event.data.reason
        if (kind === 'completed' || kind === 'max-tokens') {
          const closing = session.snapshotEvents().findLast(item =>
            item.type === 'assistant/message' && item.data.turn === claim.turn && item.data.message.content.length > 0)
          const text = closing?.type === 'assistant/message'
            ? closing.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n').slice(0, 20000)
            : ''
          settle(id, { stop_reason: kind, ...(text ? { unformatted: text } : {}) })
        } else if (kind === 'aborted' || kind === 'interrupted' || kind === 'blocked') {
          settle(id, { stop_reason: kind === 'blocked' ? 'refusal' : 'aborted' })
        } else {
          const provider = session.requestHeader()?.config.provider ?? ctx.agents.get(childId)?.model.current()?.provider
          const reason = 'error' in event.data.reason ? event.data.reason.error?.message : undefined
          const error = isCliProvider(provider) && typeof reason === 'string' && reason.trim()
            ? reason.trim().slice(0, 1000)
            : 'Agent turn failed.'
          settle(id, { stop_reason: 'error', error })
        }
      }
    }, { global: true }),
    ctx.on('agent/inbox/discarded', ({ agent, message }) => {
      if (agent.id === childId) settle(message.id, { stop_reason: 'aborted' })
    }, { global: true }),
  ]
  const dispose = () => {
    for (const off of listeners) off()
  }
  return {
    dispose,
    forMessage(id: string) {
      delivered = id
      const outcome = early.get(id)
      early.clear()
      if (outcome) settle(id, outcome)
      return result
    },
  }
}

export function apply(ctx: Context, config: Config): void {
  if (config.role !== 'leader' && config.role !== 'implementer') throw new Error('Work tools need a Leader or Implementer role.')
  const caller = (exec: Pick<ToolRunContext, 'agent'>) => {
    if (exec.agent === undefined) throw new Error('Work tools require a calling agent.')
    const root = ctx.symphonaiBoard.root(exec.agent)
    if (root.leader !== (config.role === 'leader') || ctx.agentPresets.composedPreset(exec.agent.ctx) !== config.role) throw new Error('Work tool role does not match the caller.')
    return { ...root, agent: exec.agent }
  }
  const revise = (root: string, child: string, id: string, change: (entry: Entry) => Entry) => ctx.symphonaiBoard.store.mutate(root, agents => ({
    agents: agents.map(agent => agent.id === child ? { ...agent, entries: agent.entries.map(entry => entry.id === id ? change(entry) : entry) } : agent), result: undefined,
  }))
  ctx.tools.guard(exec => {
    if (
      exec.agent &&
      ctx.agentPresets.composedPreset(exec.agent.ctx) === config.role &&
      ['agent', 'send_message', 'submit_report', 'propose_plan'].includes(exec.name)
    ) {
      try {
        validateSizes(exec.arguments)
      } catch (error) {
        return error instanceof Error ? error.message : 'Invalid work input.'
      }
    }
    return undefined
  })
  if (config.role === 'implementer') {
    ctx.inject(['sandboxPolicy'], scope => {
      scope.on('agent/created', ({ agent }) => {
        if (scope.agentPresets.composedPreset(agent.ctx) !== 'implementer') return
        const cache = resolve(process.env.npm_config_cache || join(homedir(), '.npm'))
        let directory: string
        try {
          directory = join(realpathSync(dirname(cache)), basename(cache))
          if (!lstatSync(directory).isDirectory()) return
        } catch { return }
        const policy = scope.get('sandboxPolicy') as { registerWritableRoot(session: Agent['session'], directory: string): () => void }
        agent.ctx.effect(() => policy.registerWritableRoot(agent.session, directory))
        return undefined
      })
    })
    const runChecks = createCheckRunner(ctx, checkTree)
    const turns = new WeakMap<Agent['session'], { turn: number; nudged: boolean; concluded: boolean; report?: (signal: AbortSignal) => Promise<void> }>()
    const specs = new WeakMap<Agent['session'], { turn?: number; text?: string }>()
    const rememberSpec = async (agent: Agent, turn?: number) => {
      const parent = agent.session.header.parentSession
      if (!parent || ctx.agentPresets.composedPreset(agent.ctx) !== 'implementer') return
      const { agents } = await ctx.symphonaiBoard.store.read(parent)
      const entry = latestSpec(agents.find(value => value.id === agent.id)?.entries ?? [])
      // A new turn or restored agent cannot own the preceding turn's checks.
      if (entry?.checks_running)
        await revise(parent, agent.id, entry.id, value => ({ ...value, checks_running: undefined }))
      specs.set(agent.session, { turn, text: entry && specMessageText(entry, agents.flatMap(value => value.entries)) })
    }
    ctx.on('agent/created', async ({ agent }) => {
      await rememberSpec(agent)
      return undefined
    })
    ctx.on('agent/pre-step', async ({ agent, turn }, next) => {
      if (specs.get(agent.session)?.turn !== turn) await rememberSpec(agent, turn)
      return next()
    }, { prepend: true })
    ctx.tools.guard(exec => {
      if (exec.agent !== undefined && turns.get(exec.agent.session)?.concluded) return 'submit_report has ended this turn. Wait for the next spec.'
    })
    ctx.on('session/event', (session, event) => {
      if (event.type === 'turn/start') turns.set(session, { turn: event.data.turn, nudged: false, concluded: false })
      if (!completedCompaction(event)) return
      const text = specs.get(session)?.text
      if (!text) return
      // Session observers cannot append while the compaction event is being published.
      queueMicrotask(() => {
        if (ctx.agents.get(session.id)?.session !== session) return
        session.append('user/message', {
          id: randomUUID() as Parameters<Agent['steer']>[0]['id'],
          role: 'user', source: { kind: 'symphonai-spec-restored' },
          content: [{ type: 'text', text: 'Current spec restored after the context was condensed.\n\n' + text }],
        }, { surfaceOp: 'append' })
      })
    })
    ctx.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
      if (signal.aborted) return
      let state = turns.get(agent.session)
      if (state === undefined || state.turn !== turn) {
        state = { turn, nudged: false, concluded: false }
        turns.set(agent.session, state)
      }
      if (state.report) {
        const report = state.report
        state.report = undefined
        await report(signal)
        return
      }
      if (state.nudged || state.concluded) return
      const root = ctx.symphonaiBoard.root(agent)
      const saved = await ctx.symphonaiBoard.store.read(root.id)
      const entry = latestSpec(saved.agents.find(value => value.id === agent.id)?.entries ?? [])
      if (signal.aborted || state.nudged || state.concluded || entry === undefined || entry.report !== undefined) return
      state.nudged = true
      agent.steer({
        id: randomUUID() as Parameters<Agent['steer']>[0]['id'], role: 'user', source: { kind: 'symphonai-report-nudge' },
        content: [{ type: 'text', text: 'Call submit_report now. If the work could not be finished, report that.' }],
      })
    })
    ctx.tools.register(
      defineTool({
        name: 'submit_report',
        description:
          'Save the report for your current spec and end the turn for system checks.',
        parameters: {
          summary: { ...field(true), description: 'Result summary.' },
          changed_files: { type: 'array', required: true, items: { type: 'string' } },
          criteria: {
            type: 'array',
            required: true,
            description: 'Numbered acceptance criterion results.',
            items: resultItems('met'),
          },
          risks_and_notes: { ...field(), description: 'Remaining risks or notes.' },
        },
        output,
        async execute(args, exec) {
          const root = caller(exec)
          const initial = await ctx.symphonaiBoard.store.read(root.id)
          const entry = latestSpec(initial.agents.find(value => value.id === root.agent.id)?.entries ?? [])
          if (!entry?.spec) throw new Error('No open spec exists for this agent.')
          const input = completeReport(args, entry.spec)
          const state = turns.get(root.agent.session)
          if (!state || state.concluded) throw new Error('Reports must be submitted during an open work turn.')
          const env = ctx.get('shellEnv') as { collect(exec: ToolRunContext): unknown }
          const dshEnv = env.collect(exec)
          const { saved, runPending } = await ctx.symphonaiBoard.store.mutate(root.id, agents => {
            const current = agents.find(owner => owner.id === root.agent.id)?.entries.find(value => value.id === entry.id)
            if (!current?.spec) throw new Error('Spec entry is unavailable.')
            const existing = current.check_results ?? current.report?.checks
            const saved = withChecks(input, existing ?? unfinishedChecks(current.spec))
            const runPending = existing === undefined && saved.checks.length > 0
            return {
              agents: agents.map(owner => owner.id === root.agent.id ? {
                ...owner, entries: owner.entries.map(value => value.id === entry.id ? {
                  ...value, report: saved, check_results: saved.checks, checks_running: runPending ? true : undefined,
                } : value),
              } : owner),
              result: { saved, runPending },
            }
          })
          // The turn owns report checks so the run_code deadline cannot limit the check set.
          state.report = async signal => {
            let report = saved
            if (runPending) {
              try {
                report = await runChecks(root.id, root.agent, entry, saved, signal, dshEnv)
              } finally {
                await revise(root.id, root.agent.id, entry.id, value => ({ ...value, checks_running: undefined }))
              }
            }
            const phaseRunNotice = await ctx.symphonaiBoard.phaseRuns.complete(root.id, entry.id)
            const deliveredText = leanReport(entry.spec_id ?? entry.id, report) +
              (phaseRunNotice ? '\n' + phaseRunNotice : '')
            try {
              if (ctx.symphonaiBoard.stops.isHeld(root.id)) await ctx.symphonaiBoard.stops.keep(root.id, deliveredText, undefined, entry.id)
              else {
                await sendWorkNotice(ctx, root.agent, root.id as Agent['id'], entry.id, deliveredText, signal)
                await recordDelivery(ctx.symphonaiBoard.store, root.id, root.agent.id, entry.id, 'report', deliveredText)
              }
            } catch {
              if (ctx.symphonaiBoard.stops.isHeld(root.id)) await ctx.symphonaiBoard.stops.keep(root.id, deliveredText, undefined, entry.id)
              else ctx.logger('symphonai-board').warn('Report saved, but delivery to the Leader failed.')
            }
          }
          state.concluded = true
          exec.concludeTurn()
          return { entryId: entry.id, accepted: true }
        },
      }),
    )
    return
  }

  ctx.tools.guard(exec=>{if(exec.name==='send_message'&&exec.agent&&ctx.symphonaiBoard.stops.isHeld(exec.agent.id))return'Work is stopped. Queue new specs with agent, or call resume_work after the person asks to continue.'})
  registerProposals(ctx)
  registerPhaseRunDecisions(ctx)
  registerCancellation(ctx)
  const saving = new Map<string, Set<string>>()
  const unreported = new Map<string, Set<string>>()
  const markActive = (rootId: string, entryId: string) => {
    let entries = saving.get(rootId)
    if (!entries) { entries = new Set(); saving.set(rootId, entries) }
    entries.add(entryId)
    let pending = unreported.get(rootId)
    if (!pending) { pending = new Set(); unreported.set(rootId, pending) }
    pending.add(entryId)
  }
  const clearSaving = (rootId: string, entryId: string, dropUnreported = false) => {
    const entries = saving.get(rootId)
    if (entries) {
      entries.delete(entryId)
      if (!entries.size) saving.delete(rootId)
    }
    if (dropUnreported) unreported.get(rootId)?.delete(entryId)
    ctx.emit('symphonai/work-settled', rootId)
  }
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'user/message') return
    const leader = ctx.agents.get(session.id)
    if (!leader || ctx.agentPresets.composedPreset(leader.ctx) !== 'leader') return
    const noticeEntry = consumeWorkNotice(leader.id, event.data.id)
    if (noticeEntry) unreported.get(leader.id)?.delete(noticeEntry)
    for (const id of ctx.symphonaiBoard.stops.takeAcknowledged(event.data.id)) {
      unreported.get(leader.id)?.delete(id)
    }
  })
  ctx.on('agent/inbox/discarded', ({ agent, message }) => {
    if (ctx.agentPresets.composedPreset(agent.ctx) === 'leader') consumeWorkNotice(agent.id, message.id)
  })
  registerReads(ctx, (rootId, entryId) => unreported.get(rootId)?.delete(entryId))
  registerStops(ctx)
  registerWaitWork(ctx, {
    isSaving: root => Boolean(saving.get(root)?.size),
    unreported: root => unreported.get(root),
  })
  ctx.tools.register(defineTool({ name: 'unqueue', description: 'Remove a queued item before it starts.', parameters: { id: { type: 'string', required: true, description: 'Queued work ID.' } }, output,
    async execute(args, exec) {
      const root = caller(exec)
      await ctx.symphonaiBoard.store.transact(root.id, current => {
        const item = current.queue?.find(item => item.work_id === args.id && (item.state === 'queued' || item.state === 'held'))
        if (!item) throw new Error('No queued item has that id; running work is not affected.')
        return {
          data: {
            ...current,
            queue: current.queue?.map(value =>
              value.id === item.id ? { ...value, state: 'removed' as const, reason: 'Removed by Leader.' } : value,
            ),
            agents: current.agents.map(agent => ({
              ...agent,
              entries: agent.entries.map(entry =>
                entry.plan
                  ? {
                      ...entry,
                      plan: {
                        ...entry.plan,
                        drafts: entry.plan.drafts.map(draft => (draft.sent_as === item.work_id ? { ...draft, sent_as: undefined } : draft)),
                      },
                    }
                  : entry,
              ),
            })),
          },
          result: undefined,
        }
      })
      return { id: args.id, state: 'removed' }
    }
  }))
  ctx.on('tools/execute', async (exec, next) => {
    if (exec.name !== 'send_message' || exec.agent === undefined) return next()
    const root = caller(exec)
    const args = exec.arguments as { agent_id?: unknown; message?: unknown }
    const target = args.agent_id
    const message = args.message
    if (typeof target !== 'string' || typeof message !== 'string') return next()
    await ctx.symphonaiBoard.assertOwner(root.id, target, exec.signal)
    if (ctx.agents.get(target as Agent['id'])?.status !== 'running') throw new Error('Call agent with agent_id and a spec to give work to an idle agent.')
    const note = { id: randomUUID(), text: message }
    const noteTarget = await ctx.symphonaiBoard.store.mutate(root.id, agents => {
      const agent = agents.find(value => value.id === target)
      const entry = agent?.entries.findLast(entry => (entry.spec || entry.planning) && entry.error === undefined)
      if (agent === undefined || entry === undefined) throw new Error('No spec exists for this note. Call agent with agent_id and a spec.')
      return {
        agents: agents.map(value =>
          value.id === target
            ? {
                ...value,
                entries: value.entries.map(value => (value.id === entry.id ? { ...value, notes: [...(value.notes ?? []), note] } : value)),
              }
            : value,
        ),
        result: { id: entry.id, workId: entry.spec_id ?? entry.plan_id ?? entry.id },
      }
    })
    const failed = () => revise(root.id, target, noteTarget.id, entry => ({ ...entry, notes: entry.notes?.map(value => value.id === note.id ? { ...value, error: 'Note delivery failed.' } : value) }))
    try {
      const text = message
      const messageId = await ctx.subagents.sendMessage(root.agent, target as Agent['id'], [{ type: 'text', text }], { signal: exec.signal })
      await recordDelivery(ctx.symphonaiBoard.store, root.id, target, noteTarget.id, 'note', text)
      return { isError: false as const, value: { messageId }, content: [{ type: 'text' as const, text: `message delivered to agent ${target}` }] }
    } catch (error) { await failed(); throw error }
  })

  const definition = readableToolInput(defineTool({
    name: 'agent',
    description: 'Delegate implementation work.',
    parameters: {
      draft: { ...field(), description: 'Approved draft ID, such as P1.2. Omit spec overrides.' },
      description: { ...field(), description: 'Spec title.' },
      goal: { ...field(), description: 'Requested outcome.' },
      edit: { ...field(), description: 'Files or folders to edit. Inherits on follow-ups.' },
      acceptance_criteria: {
        type: 'array',
        items: { type: 'string' },
        description: 'Criteria for this spec.',
      },
      do_not_touch: { ...field(), description: 'Files or areas outside the edit scope.' },
      context: { ...field(), description: 'Relevant background. Inherits on follow-ups.' },
      contract: { ...field(), description: 'Requirements any implementation must preserve.' },
      no_checks: {
        ...field(),
        description: 'Why verification cannot be run when no check is supplied.',
      },
      checks: {
        type: 'array',
        items: { type: 'string' },
        description: 'Verification commands. Up to 10 minutes per command.',
      },
      cwd: { ...field(), description: 'Working directory for the spec.' },
      agent_id: { ...field(), description: 'Target agent for an explicit assignment.' },
      follows: {
        type: 'string',
        required: true,
        description: 'Parent work ID or new.',
      },
      follow_up: {
        type: 'string',
        enum: ['continue', 'fresh'],
        description: 'With a parent work ID, continue its agent (the default) or replace it with a fresh agent.',
      },
    },
    output: {
      ...output,
      presentationMeta: (_args, value) => ({ symphonaiSpec: value }),
      render: (_args, value) => {
        if (value && typeof value === 'object' && 'kind' in value && (value.kind === 'queued' || value.kind === 'stopped'))
          return [{ type: 'text', text: String(value.text) }]
        const delivered = value as {
          subagentId: string
          isNew: boolean
          specId?: string
          label: string
        }
        return [
          {
            type: 'text',
            text: `Spec ${delivered.specId} delivered to ${delivered.label} (${delivered.isNew ? 'new agent' : 'existing agent'}).`,
          },
        ]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec): Promise<import('@deepseek-ai/dsh-tools').ToolExecutionSuccess['value']> {
      const root = caller(exec)
      const role = 'implementer' as const
      validateSizes(args)
      const forced = ctx.symphonaiBoard.queue.forced(exec.callId)
      const queueItem = ctx.symphonaiBoard.queue.current(exec.callId)
      if (args.draft && ['goal', 'edit', 'description', 'acceptance_criteria', 'checks', 'no_checks', 'context', 'contract', 'do_not_touch', 'cwd'].some(field => Reflect.get(args, field) !== undefined)) throw new Error('Send the approved draft without spec overrides.')
      const approvedDraft = args.draft ? await ctx.symphonaiBoard.plans.resolve(root.id, args.draft, queueItem?.work_id) : undefined
      let batch = forced?.batch_id ?? queueItem?.entry.batch_id ?? batchFor(root.agent)
      const before = await ctx.symphonaiBoard.store.read(root.id)
      const savedEntries = workAgents(before).flatMap(agent => agent.entries)
      const parent = args.follows !== 'new' ? savedEntries.find(entry => entry.spec_id === args.follows) : undefined
      if (isPhaseSpec(parent)) batch = parent!.batch_id!
      const phaseRun = phaseRunFor(before, { batch_id: batch })
      const requestSource = forced?.original_batch ?? batchFor(root.agent)
      const spec = parseSpec(approvedDraft ?? args, parent?.spec ? effectiveSpec(parent, savedEntries) : undefined)
      exec.signal.throwIfAborted()
      const routing = ctx.get('symphonaiRouting') as { get(exec: Pick<ToolRunContext, 'agent' | 'token'>): { id: Agent['id']; isNew: boolean; replaces?: string; slot?: number; queued?: boolean; reason?: string; target_agent?: string } }
      const { id: childId, isNew, replaces, slot: routedSlot, queued: routedQueued, reason, target_agent } = routing.get(exec)
      let queued = routedQueued || ctx.symphonaiBoard.stops.isHeld(root.id)
      if (!queued && !isNew && ctx.agents.get(childId)?.status === 'running')
        throw new Error(`Agent ${childId} is busy. Wait for it to finish.`)
      if (isPhaseSpec({ batch_id: batch })) {
        const state = phaseRun?.state
        if (
          state !== 'running' &&
          !(state === 'paused' && ctx.symphonaiBoard.stops.isHeld(root.id)) &&
          !(state === 'needs_attention' && (forced?.resolving || queueItem?.entry.resolving))
        )
          throw new Error(`${await phaseName(phaseRun?.phase ?? parent?.phase, phaseRun?.branch ?? 'Phase work')} is ${state ?? 'unavailable'}; new deliveries are paused.`)
      }
      const entry: Entry = queueItem?.entry ?? {
        id: randomUUID(),
        batch_id: batch,
        phase: phaseRun?.phase ?? parent?.phase,
        resolving: forced?.resolving,
        continuing: forced?.continuing,
        request: requestFor(root.agent, requestSource),
        request_source: requestSource,
        request_changed: !parent || (parent.request_source ?? parent.batch_id) !== requestSource,
        own_fields: parent
          ? Object.keys(args).filter(field =>
              [
                'goal',
                'description',
                'edit',
                'do_not_touch',
                'context',
                'contract',
                'acceptance_criteria',
                'checks',
                'no_checks',
                'cwd',
              ].includes(field),
            )
          : undefined,
        spec,
      }
      const allNone = (models: SlotModels) => {
        const limit = ctx.symphonaiBoard.roles.settings().implementer.limit
        return !Array.from({ length: limit }, (_, index) => index + 1).some(slot => models[String(slot)] !== '')
      }
      let resolvedSlotModels = await ctx.symphonaiBoard.roles.slotModels(root.id, before)
      const chosenSlot = routedSlot ?? 1
      let chosenModel: SlotModel | undefined = !queued ? resolvedSlotModels[String(chosenSlot)] : undefined
      let selection: Awaited<ReturnType<typeof ctx.symphonaiBoard.roles.select>> | undefined
      let requeue = false
      let txResult!: { label: string; specId: string; message: string; queueText?: string }
      for (let attempt = 0; ; attempt++) {
        if (!queued && !chosenModel) {
          if (allNone(resolvedSlotModels)) {
            throw new Error('Every Implementer slot is set to None. Ask the person to choose a model in the Agents panel.')
          }
          queued = true
          requeue = true
          selection = undefined
        } else if (!queued && chosenModel) {
          try {
            selection = await ctx.symphonaiBoard.roles.select(chosenModel, root.agent, exec.signal)
          } catch (error) {
            if (exec.signal.aborted || attempt >= 2) throw error
            const latest = await ctx.symphonaiBoard.roles.slotModels(root.id)
            const nextModel = latest[String(chosenSlot)]
            if (sameModel(nextModel, chosenModel)) throw error
            resolvedSlotModels = latest
            if (!isNew || !nextModel) {
              if (allNone(latest)) {
                throw new Error('Every Implementer slot is set to None. Ask the person to choose a model in the Agents panel.')
              }
              queued = true
              requeue = true
              selection = undefined
            } else {
              chosenModel = nextModel
              continue
            }
          }
        }
        const outcome = await ctx.symphonaiBoard.store.transact<{ label: string; specId: string; message: string; queueText?: string } | { retry: SlotModels }>(root.id, async current => {
          if (ctx.symphonaiBoard.stops.isHeld(root.id)) {
            queued = true
            requeue = false
          }
          const slotModels = current.slot_models ?? resolvedSlotModels
          if (!queued && current.slot_models && !sameModel(current.slot_models[String(chosenSlot)], chosenModel)) {
            const nextModel = current.slot_models[String(chosenSlot)]
            if (isNew && nextModel && attempt < 2) {
              return { data: current, result: { retry: slotModels } }
            }
            if (allNone(slotModels)) {
              throw new Error('Every Implementer slot is set to None. Ask the person to choose a model in the Agents panel.')
            }
            queued = true
            requeue = true
            selection = undefined
          }
          const agents = current.agents
          const ids = workAgents(current)
          if (queueItem && queued) {
            const waitReason = requeue ? 'for a free slot on its current model' : reason
            return {
              data: current.slot_models ? current : { ...current, slot_models: slotModels },
              result: { label: '', specId: queueItem.work_id, message: '', queueText: `${queueItem.work_id} queued: waiting ${waitReason}.` },
            }
          }
          if (queued && (current.queue ?? []).filter(item => (item.state === 'queued' || item.state === 'held')).length >= 16) throw new Error('Queue full (16). Wait for work to finish.')
          const specId = queueItem?.work_id ?? nextSpecId(ids, args.follows)
          const sending = args.draft
            ? resolveDraft(agents, args.draft, queueItem?.work_id)
            : undefined
          const currentAgents = sending
            ? agents.map(agent => ({
                ...agent,
                entries: agent.entries.map(entry =>
                  entry.id === sending.planEntry.id
                    ? {
                        ...entry,
                        plan: {
                          ...entry.plan!,
                          drafts: entry.plan!.drafts.map((draft, index) =>
                            index === sending.number - 1 ? { ...draft, sent_as: specId } : draft,
                          ),
                        },
                      }
                    : entry,
                ),
              }))
            : [...agents]
          const savedEntry: Entry = queueItem?.entry ?? {
            ...entry,
            phase: entry.phase ?? sending?.planEntry.phase,
            ...(parent
              ? {
                  spec: {
                    ...spec,
                    ...(!entry.own_fields?.includes('context') ? { context: undefined } : {}),
                    ...(!entry.own_fields?.includes('do_not_touch') ? { do_not_touch: undefined } : {}),
                  },
                }
              : {}),
            ...((args.draft ?? parent?.draft_id) ? { draft_id: args.draft ?? parent?.draft_id } : {}),
            spec_id: specId,
            ...(args.follows === 'new' ? {} : { follows: args.follows }),
          }
          if (queued) {
            const waitReason = requeue ? 'for a free slot on its current model' : (reason ?? `for a free ${role}`)
            const text = `${specId} ${ctx.symphonaiBoard.stops.isHeld(root.id) ? 'held: waiting for resume' : `queued: waiting ${waitReason}`}.`
            return {
              data: {
                ...current,
                slot_models: slotModels,
                agents: currentAgents,
                queue: [
                  ...(current.queue ?? []),
                  {
                    id: entry.id,
                    work_id: specId,
                    role,
                    entry: savedEntry,
                    args: { ...args },
                    reason: waitReason,
                    queued_at: Date.now(),
                    target_agent: requeue ? undefined : target_agent,
                    state: ctx.symphonaiBoard.stops.isHeld(root.id) ? ('held' as const) : ('queued' as const),
                  },
                ],
              },
              result: { label: '', specId, message: '', queueText: text },
            }
          }
          const prior = agents.find(agent => agent.id === childId)
          const sameRole = agents.filter(agent => (agent.role ?? 'implementer') === role)
          const predecessor = prior ?? sameRole.find(agent => agent.id === replaces)
          const used = new Set(sameRole.flatMap((agent, index) =>
            !agent.replaced_by && agent.entries.some(entry => entry.error === undefined) ? [slotNumber(agent, index)] : []))
          const number = routedSlot ?? (predecessor ? slotNumber(predecessor, sameRole.indexOf(predecessor)) : [1, 2, 3].find(number => !used.has(number)))
          if (number === undefined) throw new Error(`No ${role} number is available.`)
          const label = `Implementer ${number}`
          const entries = ids.flatMap(agent => agent.entries)
          const freshParent = isNew && savedEntry.follows
            ? entries.find(entry => entry.spec_id === savedEntry.follows)
            : undefined
          const message = specMessageText(savedEntry, entries, freshParent)
          const deliveredAgents =
            prior === undefined
              ? [
                  ...currentAgents,
                  { id: childId, role, label, number, ...(selection?.model ? { model: selection.model } : {}), entries: [savedEntry] },
                ]
              : currentAgents.map(agent => (agent.id === childId ? { ...agent, entries: [...agent.entries, savedEntry] } : agent))
          return {
            data: {
              ...current,
              slot_models: slotModels,
              agents: deliveredAgents,
              queue: queueItem
                ? current.queue?.map(item =>
                    item.id === queueItem.id ? { ...item, state: 'delivered' as const, target_agent: childId } : item,
                  )
                : current.queue,
            },
            result: { label, specId, message, queueText: undefined },
          }
        })
        if ('retry' in outcome) {
          resolvedSlotModels = outcome.retry
          chosenModel = outcome.retry[String(chosenSlot)]
          continue
        }
        txResult = outcome
        break
      }
      if (requeue && txResult.queueText) ctx.symphonaiBoard.queue.schedule(root.id, true)
      const { label, specId, message: initialMessage, queueText } = txResult
      if (queueText) return { kind: 'queued', workId: specId, text: queueText }
      try {
        const deliverySignal = ctx.symphonaiBoard.stops.signal(root.id, exec.signal)
        const currentEntry = (await ctx.symphonaiBoard.store.read(root.id)).agents
          .find(agent => agent.id === childId)!
          .entries.find(value => value.id === entry.id)!
        const { workspace, setupFailure } = await ctx.symphonaiBoard.phaseRuns.beforeDelivery(root.id, childId, currentEntry, parent, deliverySignal)
        const message =
          initialMessage +
          (setupFailure ? `\n\nSetup failed in this worktree. End of output:\n${setupFailure}` : '')
        const stopLateDelivery = async () => {
          if (!ctx.symphonaiBoard.stops.isHeld(root.id)) return false
          ctx.subagents.interrupt(childId, { kind: 'ancestor', agent: root.agent })
          await ctx.agents.get(childId)?.whenIdle()
          await revise(root.id, childId, entry.id, value => ({ ...value, stopped: true }))
          await ctx.symphonaiBoard.store.transact(root.id, current => ({
            data: {
              ...current,
              stop: current.stop
                ? {
                    ...current.stop,
                    interrupted: [...new Set([...current.stop.interrupted, specId])],
                    agents: [...new Set([...current.stop.agents, childId])],
                  }
                : undefined,
            },
            result: undefined,
          }))
          return true
        }
        if (ctx.symphonaiBoard.stops.isHeld(root.id)) throw new Error('Work is stopped.')
        let stopTurnWatch: (() => void) | undefined
        if (!isNew) {
          if (workspace && ctx.agents.get(childId)) await ctx.symphonaiBoard.phaseRuns.directory().set(ctx.agents.get(childId)!, workspace, exec.signal)
          const turn = watchDeliveredTurn(ctx, childId)
          markActive(root.id, entry.id)
          try {
            const messageId = await ctx.subagents.sendMessage(root.agent, childId, [{ type: 'text', text: message }], { signal: deliverySignal })
            if (await stopLateDelivery()) {
              turn.dispose()
              clearSaving(root.id, entry.id, true)
              return { kind: 'stopped', workId: specId, text: `${specId} stopped; waiting for resume.` }
            }
            await recordDelivery(ctx.symphonaiBoard.store, root.id, childId, entry.id, 'spec', message)
            void turn.forMessage(messageId).then(outcome => {
              if (ctx.symphonaiBoard.stops.isHeld(root.id)) return
              return revise(root.id, childId, entry.id, value =>
                value.report || value.stopped ? value : { ...value, ...outcome })
            })
              .catch(() => ctx.logger.warn('Could not save the reused agent turn outcome.'))
              .finally(() => clearSaving(root.id, entry.id))
          } catch (error) {
            turn.dispose()
            clearSaving(root.id, entry.id, true)
            throw error
          }
          return { kind: 'activation', subagentId: childId, isNew: false, entryId: entry.id, specId, label, description: firstLine(spec.description, 200) }
        }
        const maxDepth = ctx.subagents.resolveMaxDepth(undefined)
        let turnError: string | undefined
        stopTurnWatch = isCliProvider(selection?.model?.provider)
          ? ctx.on('session/event', (session, event) => {
              if (session.id === childId && event.type === 'turn/end' && event.data.reason.kind === 'error') {
                turnError = event.data.reason.error.message.trim().slice(0, 1000) || undefined
              }
            }, { global: true })
          : undefined
        markActive(root.id, entry.id)
        try {
          const started = await ctx.subagents.startActivation({
            provider: 'spawn',
            childId,
            prompt: [{ type: 'text', text: message }],
            parent: root.agent,
            ...(selection?.agentOptions ? { agentOptions: selection.agentOptions } : {}),
            agentPreset: role,
            ...(maxDepth === undefined ? {} : { maxDepth }),
            ...(workspace ? { cwd: workspace } : spec.cwd === undefined ? {} : { cwd: spec.cwd }),
            label,
            signal: deliverySignal,
            delivery: 'parent',
          })
          if (replaces !== undefined) {
            await ctx.symphonaiBoard.store.mutate(root.id, agents => ({
              agents: agents.map(agent => agent.id === replaces ? { ...agent, replaced_by: childId } : agent),
              result: undefined,
            }))
          }
          if (await stopLateDelivery()) {
            stopTurnWatch?.()
            clearSaving(root.id, entry.id, true)
            return { kind: 'stopped', workId: specId, text: `${specId} stopped; waiting for resume.` }
          }
          await recordDelivery(ctx.symphonaiBoard.store, root.id, childId, entry.id, 'spec', message)
          const cliError = async () => {
            if (turnError) return turnError
            if (!isCliProvider(selection?.model?.provider)) return undefined
            const events = ctx.agents.get(childId)?.session.snapshotEvents()
              ?? await ctx.sessionQuery.readSession(childId).then(log => log.events).catch(() => undefined)
            const end = events?.findLast(event => event.type === 'turn/end')
            if (end?.type !== 'turn/end' || end.data.reason.kind !== 'error') return undefined
            return end.data.reason.error.message.trim().slice(0, 1000) || undefined
          }
          void started.result.then(async result => {
            const text = result.output.filter(block => block.type === 'text').map(block => block.text).join('\n').slice(0, 20000)
            const error = result.stopReason === 'error' ? await cliError() : undefined
            await revise(root.id, childId, entry.id, value =>
              value.report || value.stopped
                ? value
                : { ...value, stop_reason: result.stopReason, ...(text ? { unformatted: text } : {}), ...(error ? { error } : {}) })
          }, async failure => {
            const reason = await cliError()
            const error = isCliProvider(selection?.model?.provider)
              ? reason ?? (failure instanceof Error && failure.message.trim() ? failure.message.trim().slice(0, 1000) : 'Agent activation failed.')
              : 'Agent activation failed.'
            await revise(root.id, childId, entry.id, value =>
              value.report || value.stopped ? value : { ...value, error })
          })
            .catch(() => { ctx.logger.warn('Could not save the agent completion fallback.') })
            .finally(() => {
              stopTurnWatch?.()
              clearSaving(root.id, entry.id)
            })
          return { kind: 'activation', subagentId: started.childId, isNew: true, entryId: entry.id, specId, label, description: firstLine(spec.description, 200) }
        } catch (error) {
          stopTurnWatch?.()
          clearSaving(root.id, entry.id, true)
          throw error
        }
      } catch (error) {
        if (ctx.symphonaiBoard.stops.isHeld(root.id)) {
          await revise(root.id, childId, entry.id, value => ({ ...value, stopped: true }))
          await ctx.symphonaiBoard.store.transact(root.id, current => ({
            data: {
              ...current,
              stop: current.stop ? { ...current.stop, interrupted: [...new Set([...current.stop.interrupted, specId])] } : undefined,
            },
            result: undefined,
          }))
          return { kind: 'stopped', workId: specId, text: `${specId} stopped; waiting for resume.` }
        }
        if (phaseRun)
          await ctx.symphonaiBoard.phaseRuns.decisions.update(root.id, phaseRun.id, phaseRun => ({
            ...phaseRun,
            state: 'needs_attention',
            reason: `${specId} delivery failed; inspect its saved work.`,
            conflict_spec: specId,
          }))
        await revise(root.id, childId, entry.id, value => ({
          ...value,
          error: 'Spec delivery failed.',
        }))
        throw error
      }
    },
  }))
  let dispose: (() => void) | undefined
  const mount = () => { if (dispose === undefined) dispose = ctx.effect(() => ctx.tools.register(definition)) }
  ctx.on('subagent/provider-added', provider => { if (provider.name === 'spawn') mount() })
  ctx.on('subagent/provider-removed', provider => { if (provider === 'spawn') { dispose?.(); dispose = undefined } })
  if (ctx.subagents.getProvider('spawn') !== undefined) mount()
  else ctx.logger.info('subagent provider "spawn" not registered yet; the "agent" tool will register when it appears')
}
