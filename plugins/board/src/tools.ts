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
import { requestFor, specMessageText, leanReport, recordDelivery, effectiveSpec } from './messages.js'
import { registerStops } from './stops.js'
import { registerCancellation } from './recovery.js'
import { registerPhaseRunDecisions, registerMergeWork } from './decisions.js'
import { registerProposals } from './propose-plan.js'
import { resolveDraft } from './plans.js'
import { registerReviews } from './reviewer.js'
import { batchFor } from './reviews.js'
import { registerAnswers } from './explorer.js'
import { completedCompaction } from './compaction.js'
import { reviewRequestSchema, nextReviewId, reviewPrompt, questionSchema, nextQuestionId, questionPrompt, parseSpec, completeReport, createCheckRunner, withChecks, checkText, nextSpecId, firstLine, isPhaseSpec, phaseRunFor, workAgents, type Entry } from './work.js'

declare module '@deepseek-ai/dsh-llm/message' {
  interface MessageSourceMap { 'symphonai-report-nudge': { kind: 'symphonai-report-nudge' } }
  interface MessageSourceMap { 'symphonai-spec-restored': { kind: 'symphonai-spec-restored' } }
}
export const name = 'symphonai-work-tools'
export const inject = ['tools', 'agentPresets', 'symphonaiBoard', 'subagents', 'symphonaiRouting', 'agents', 'shell', 'workingDirectory', 'shellEnv', 'sessionQuery']
export interface Config { role: 'leader' | 'implementer' | 'explorer' | 'reviewer' }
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
      description: 'Concise evidence; use path:line for locations when useful.',
    },
  },
})
const field = (required = false) => ({ type: 'string' as const, ...(required ? { required: true as const } : {}) })
const latestSpec = (entries: readonly Entry[]) => entries.findLast(entry => entry.spec !== undefined && entry.error === undefined)

export function apply(ctx: Context, config: Config): void {
  if (config.role !== 'leader' && config.role !== 'implementer' && config.role !== 'explorer' && config.role !== 'reviewer') throw new Error('Work tools need a Leader, Implementer or Explorer role.')
  const caller = (exec: Pick<ToolRunContext, 'agent'>) => {
    if (exec.agent === undefined) throw new Error('Work tools require a calling agent.')
    const root = ctx.symphonaiBoard.root(exec.agent)
    if (root.leader !== (config.role === 'leader') || ctx.agentPresets.composedPreset(exec.agent.ctx) !== config.role) throw new Error('Work tool role does not match the caller.')
    return { ...root, agent: exec.agent }
  }
  const revise = (root: string, child: string, id: string, change: (entry: Entry) => Entry) => ctx.symphonaiBoard.store.mutate(root, agents => ({
    agents: agents.map(agent => agent.id === child ? { ...agent, entries: agent.entries.map(entry => entry.id === id ? change(entry) : entry) } : agent), result: undefined,
  }))
  registerReads(ctx)
  ctx.tools.guard(exec => {
    if (
      exec.agent &&
      ctx.agentPresets.composedPreset(exec.agent.ctx) === config.role &&
      ['agent', 'send_message', 'submit_report', 'propose_plan', 'submit_review', 'submit_answer'].includes(exec.name)
    ) {
      try {
        validateSizes(exec.arguments)
      } catch (error) {
        return error instanceof Error ? error.message : 'Invalid work input.'
      }
    }
    return undefined
  })
  if (config.role === 'reviewer') { registerReviews(ctx); return }
  if (config.role === 'explorer') { registerAnswers(ctx); return }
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
    const runChecks = createCheckRunner(ctx)
    const turns = new WeakMap<Agent['session'], { turn: number; nudged: boolean; concluded: boolean }>()
    const specs = new WeakMap<Agent['session'], { turn?: number; text?: string }>()
    const rememberSpec = async (agent: Agent, turn?: number) => {
      const parent = agent.session.header.parentSession
      if (!parent || ctx.agentPresets.composedPreset(agent.ctx) !== 'implementer') return
      const { agents } = await ctx.symphonaiBoard.store.read(parent)
      const entry = latestSpec(agents.find(value => value.id === agent.id)?.entries ?? [])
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
          'Report every numbered criterion for the latest spec; the system runs its checks once. The plugin derives the outcome, delivers the report and ends your turn.',
        parameters: {
          summary: { ...field(true), description: 'Lead with the result; keep the summary concise. Full text is saved.' },
          changed_files: { type: 'array', required: true, items: { type: 'string' } },
          criteria: {
            type: 'array',
            required: true,
            description: 'Exactly one numbered result for every acceptance criterion.',
            items: resultItems('met'),
          },
          risks_and_notes: field(),
        },
        output,
        async execute(args, exec) {
          const root = caller(exec)
          const initial = await ctx.symphonaiBoard.store.read(root.id)
          const entry = latestSpec(initial.agents.find(value => value.id === root.agent.id)?.entries ?? [])
          if (!entry?.spec) throw new Error('No open spec exists for this agent.')
          const input = completeReport(args, entry.spec)
          const checks = await runChecks(root.id, root.agent, entry, exec)
          const report = withChecks(input, checks)
          const saved = await ctx.symphonaiBoard.store.mutate(root.id, agents => ({
            agents: agents.map(value =>
              value.id === root.agent.id
                ? { ...value, entries: value.entries.map(value => (value.id === entry.id ? { ...value, report } : value)) }
                : value,
            ),
            result: { id: entry.id, report },
          }))
          const phaseRunNotice = await ctx.symphonaiBoard.phaseRuns.complete(root.id, entry.id)
          const blocked = await ctx.symphonaiBoard.queue.blockFailed(root.id)
          const deliveredText =
            leanReport(entry.spec_id ?? entry.id, saved.report) +
            (phaseRunNotice ? '\n' + phaseRunNotice : '') +
            (blocked.length ? '\n' + blocked.join('\n') : '')
          let delivered = false
          try {
            if (ctx.symphonaiBoard.stops.isHeld(root.id)) await ctx.symphonaiBoard.stops.keep(root.id, deliveredText)
            else
              await ctx.subagents.sendMessage(root.agent, root.id as Agent['id'], [{ type: 'text', text: deliveredText }], {
                signal: exec.signal,
              })
            delivered = !ctx.symphonaiBoard.stops.isHeld(root.id)
            if (delivered) await recordDelivery(ctx.symphonaiBoard.store, root.id, root.agent.id, entry.id, 'report', deliveredText)
          } catch {
            if (ctx.symphonaiBoard.stops.isHeld(root.id)) await ctx.symphonaiBoard.stops.keep(root.id, deliveredText)
            // concludeTurn is carried only by successful tool results. Return a
            // visible delivery error in that success value, with the saved report.
          }
          const state = turns.get(root.agent.session)
          if (state !== undefined) state.concluded = true
          exec.concludeTurn()
          return {
            entryId: saved.id,
            saved: true,
            delivered,
            outcome: report.outcome,
            checks: checks.map(value => ({ ...value, text: checkText(value) })),
            ...(ctx.symphonaiBoard.stops.isHeld(root.id)
              ? { held: true }
              : delivered
                ? {}
                : { error: 'Report saved, but delivery to the Leader failed. Your turn is ending.' }),
          }
        },
      }),
    )
    return
  }

  ctx.tools.guard(exec=>{if(exec.name==='send_message'&&exec.agent&&ctx.symphonaiBoard.stops.isHeld(exec.agent.id))return'Work is stopped. Queue new specs with agent, or call resume_work after the person asks to continue.'})
  registerProposals(ctx)
  registerPhaseRunDecisions(ctx)
  registerMergeWork(ctx)
  registerCancellation(ctx)
  registerStops(ctx)
  ctx.tools.register(defineTool({ name: 'unqueue', description: 'Remove queued work by its id. Running work is not affected.', parameters: { id: { type: 'string', required: true } }, output,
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
      const entry = agent?.entries.findLast(entry => (entry.spec || entry.question || entry.review || entry.planning) && entry.error === undefined)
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
        result: { id: entry.id, workId: entry.spec_id ?? entry.question_id ?? entry.review_id ?? entry.plan_id ?? entry.id },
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
    description:
      'Delegate a spec to an implementer (default role), one code question to an explorer, spec_ids to a reviewer. Use draft to send an approved plan draft as new Implementer work. Explorer calls need question and optional context, not spec fields. Every call sets follows to an earlier S, Q or R id or new. New work reuses an idle agent of that role or starts one within its limit.',
    parameters: {
      role: {
        type: 'string',
        enum: ['implementer', 'explorer', 'reviewer'],
        description: 'Defaults to implementer. Explorers answer code questions; Reviewers check spec_ids. Both change nothing.',
      },
      draft: { ...field(), description: 'Send an approved plan draft, such as P1.2. No spec overrides; dependencies must have completed.' },
      spec_ids: { type: 'array', items: { type: 'string' }, description: 'Reviewer only: ids of specs with reports to review.' },
      question: field(),
      description: { ...field(), description: 'A short description naming what this builds; full text is saved.' },
      goal: { ...field(), description: 'What to achieve and why; for a follow-up, describe what changes.' },
      edit: { ...field(), description: 'Files/folders this spec may change. Optional on follow-ups: inherited from parent.' },
      acceptance_criteria: {
        type: 'array',
        items: { type: 'string' },
        description: 'At least one criterion describing done; give this follow-up’s own criteria.',
      },
      do_not_touch: field(),
      context: { ...field(), description: 'Decisions and facts the agent cannot discover; inherited if omitted on a follow-up.' },
      contract: { ...field(), description: 'Interfaces and constraints the work must respect.' },
      no_checks: {
        ...field(),
        description:
          'Explain verification that cannot be run, such as documentation; prefer concise notes and provide checks when possible.',
      },
      checks: {
        type: 'array',
        items: { type: 'string' },
        description: 'Prefer one to three output-verifying commands. The system runs them once within a shared six-minute budget.',
      },
      cwd: field(),
      agent_id: field(),
      follows: {
        type: 'string',
        required: true,
        description:
          'The work id this continues, such as S2 or Q2, including fixes and follow-up questions. Use new only for work that does not continue an earlier spec.',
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
          questionId?: string
          reviewId?: string
          label: string
        }
        return [
          {
            type: 'text',
            text: `${delivered.reviewId ? `Review ${delivered.reviewId}` : delivered.questionId ? `Question ${delivered.questionId}` : `Spec ${delivered.specId}`} delivered to ${delivered.label} (${delivered.isNew ? 'new agent' : 'existing agent'}).`,
          },
        ]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec): Promise<import('@deepseek-ai/dsh-tools').ToolExecutionSuccess['value']> {
      const root = caller(exec)
      const role = args.role ?? 'implementer'
      if (role !== 'implementer' && role !== 'explorer' && role !== 'reviewer') throw new Error('Unknown agent role.')
      validateSizes(args)
      const forced = ctx.symphonaiBoard.queue.forced(exec.callId)
      const queueItem = ctx.symphonaiBoard.queue.current(exec.callId)
      if (args.draft && ['goal', 'edit', 'description', 'acceptance_criteria', 'checks', 'no_checks', 'context', 'contract', 'do_not_touch', 'cwd', 'question', 'spec_ids'].some(field => Reflect.get(args, field) !== undefined)) throw new Error('Send the approved draft without spec overrides.')
      const approvedDraft = args.draft ? await ctx.symphonaiBoard.plans.resolve(root.id, args.draft, queueItem?.work_id) : undefined
      const review = role === 'reviewer' ? reviewRequestSchema.parse(args) : undefined
      const automaticBatch = ctx.symphonaiBoard.reviews.automaticBatch(exec)
      let batch = forced?.batch_id ?? queueItem?.entry.batch_id ?? automaticBatch ?? batchFor(root.agent)
      const question = role === 'explorer' ? questionSchema.parse(args) : undefined
      const before = await ctx.symphonaiBoard.store.read(root.id)
      const savedEntries = workAgents(before).flatMap(agent => agent.entries)
      const parent = role === 'implementer' && args.follows !== 'new' ? savedEntries.find(entry => entry.spec_id === args.follows) : undefined
      if (isPhaseSpec(parent)) batch = parent!.batch_id!
      const reviewed = new Set(review?.spec_ids.flatMap(id => {
        const item = before.agents.flatMap(agent => agent.entries).find(entry => entry.spec_id === id)
        return isPhaseSpec(item) ? [item!.batch_id!] : []
      }))
      if (!forced && !queueItem && reviewed.size === 1) batch = [...reviewed][0]!
      const phaseRun = phaseRunFor(before, { batch_id: batch })
      const requestSource = forced?.original_batch ?? batchFor(root.agent)
      const spec = role === 'implementer' ? parseSpec(approvedDraft ?? args, parent?.spec ? effectiveSpec(parent, savedEntries) : undefined) : undefined
      exec.signal.throwIfAborted()
      const routing = ctx.get('symphonaiRouting') as { get(exec: Pick<ToolRunContext, 'agent' | 'token'>): { id: Agent['id']; isNew: boolean; queued?: boolean; reason?: string; target_agent?: string } }
      const { id: childId, isNew, queued: routedQueued, reason, target_agent } = routing.get(exec)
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
        ...(spec
          ? {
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
            }
          : {}),
        ...(review ? { review: { ...review, round: 1, automatic: automaticBatch !== undefined } } : question ? { question } : { spec }),
      }
      const selection = !queued && isNew ? await ctx.symphonaiBoard.roles.select(role, root.agent, exec.signal) : undefined
      const { label, specId, message: initialMessage, queueText } = await ctx.symphonaiBoard.store.transact<{ label: string; specId: string; message: string; queueText?: string }>(root.id, async current => {
        if(ctx.symphonaiBoard.stops.isHeld(root.id))queued=true
        const agents = current.agents
        const ids = workAgents(current)
        if (queueItem && queued) return { data: current, result: { label: '', specId: queueItem.work_id, message: '', queueText: `${queueItem.work_id} queued: waiting ${reason}.` } }
        if (queued && (current.queue ?? []).filter(item => (item.state === 'queued' || item.state === 'held')).length >= 16) throw new Error('Queue full (16). Wait for work to finish.')
        const specId = queueItem?.work_id ?? (review ? nextReviewId(ids) : question ? nextQuestionId(ids) : nextSpecId(ids, args.follows))
        const sending = args.draft
          ? resolveDraft(agents, args.draft, id => ctx.agents.get(id as Agent['id'])?.status === 'running', true, queueItem?.work_id)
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
        const rounds = ids
          .flatMap(agent => agent.entries)
          .filter(entry => entry.id !== queueItem?.entry.id && entry.batch_id === batch && entry.review).length
        if (
          review &&
          automaticBatch !== undefined &&
          agents.some(agent =>
            agent.entries.some(
              entry => entry.batch_id === batch && entry.review && review.spec_ids.every(id => entry.review!.spec_ids.includes(id)),
            ),
          )
        )
          throw new Error('This round has already been reviewed or reserved for review.')
        if (review && rounds >= 2)
          throw new Error(
            'Review cap reached: two reviews have already started for this batch. Stop and tell the person about remaining must_fix findings.',
          )
        if (
          review &&
          review.spec_ids.some(id => !agents.some(agent => agent.entries.some(entry => entry.spec_id === id && entry.spec && entry.report)))
        )
          throw new Error('Each reviewed spec id must exist and have a report.')
        const savedEntry: Entry = queueItem?.entry ?? {
          ...entry,
          phase: entry.phase ?? sending?.planEntry.phase,
          ...(parent && spec
            ? {
                spec: {
                  ...spec,
                  ...(!entry.own_fields?.includes('context') ? { context: undefined } : {}),
                  ...(!entry.own_fields?.includes('do_not_touch') ? { do_not_touch: undefined } : {}),
                },
              }
            : {}),
          ...((args.draft ?? parent?.draft_id) ? { draft_id: args.draft ?? parent?.draft_id } : {}),
          ...(review
            ? { review_id: specId, review: { ...review, round: rounds + 1, automatic: automaticBatch !== undefined } }
            : question
              ? { question_id: specId }
              : { spec_id: specId }),
          ...(args.follows === 'new' ? {} : { follows: args.follows }),
        }
        if (queued) {
          const text = `${specId} ${ctx.symphonaiBoard.stops.isHeld(root.id) ? 'held: waiting for resume' : `queued: waiting ${reason}`}.`
          return {
            data: {
              ...current,
              agents: currentAgents,
              queue: [
                ...(current.queue ?? []),
                {
                  id: entry.id,
                  work_id: specId,
                  role,
                  entry: savedEntry,
                  args: { ...args },
                  reason: reason ?? `for a free ${role}`,
                  queued_at: Date.now(),
                  target_agent,
                  state: ctx.symphonaiBoard.stops.isHeld(root.id) ? ('held' as const) : ('queued' as const),
                },
              ],
            },
            result: { label: '', specId, message: '', queueText: text },
          }
        }
        const prior = agents.find(agent => agent.id === childId)
        const sameRole = agents.filter(agent => (agent.role ?? 'implementer') === role)
        const used = new Set(sameRole.filter(agent => agent.entries.some(entry => entry.error === undefined)).map(agent => agent.number ?? sameRole.indexOf(agent) + 1))
        const number = prior?.number ?? (prior === undefined ? [1, 2, 3].find(number => !used.has(number)) : sameRole.indexOf(prior) + 1)
        if (number === undefined) throw new Error(`No ${role} number is available.`)
        const label = `${role === 'reviewer' ? 'Reviewer' : role === 'explorer' ? 'Explorer' : 'Implementer'} ${number}`
        const message = review
          ? reviewPrompt(savedEntry, agents)
          : question
            ? questionPrompt(question, specId, args.follows)
            : specMessageText(savedEntry, ids.flatMap(agent => agent.entries))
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
      if (queueText) return { kind: 'queued', workId: specId, text: queueText }
      const ids: Record<string, string | boolean> = review ? { reviewId: specId } : question ? { questionId: specId } : { specId }
      try {
        const deliverySignal = ctx.symphonaiBoard.stops.signal(root.id, exec.signal)
        const currentEntry = (await ctx.symphonaiBoard.store.read(root.id)).agents
          .find(agent => agent.id === childId)!
          .entries.find(value => value.id === entry.id)!
        const { workspace, setupFailure } = await ctx.symphonaiBoard.phaseRuns.beforeDelivery(root.id, childId, currentEntry, parent, deliverySignal)
        const phaseRun =
          workspace && review
            ? phaseRunFor(await ctx.symphonaiBoard.store.read(root.id), currentEntry)
            : undefined
        const message =
          initialMessage +
          (phaseRun ? `\nPhase branch: ${phaseRun.branch}; base: ${phaseRun.base}. Read git diff ${phaseRun.base}..HEAD in ${workspace}.` : '') +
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
                    interrupted: spec ? [...new Set([...current.stop.interrupted, specId])] : current.stop.interrupted,
                    agents: [...new Set([...current.stop.agents, childId])],
                  }
                : undefined,
            },
            result: undefined,
          }))
          return true
        }
        if (ctx.symphonaiBoard.stops.isHeld(root.id)) throw new Error('Work is stopped.')
        if (!isNew) {
          if (workspace && ctx.agents.get(childId)) await ctx.symphonaiBoard.phaseRuns.directory().set(ctx.agents.get(childId)!, workspace, exec.signal)
          await ctx.subagents.sendMessage(root.agent, childId, [{ type: 'text', text: message }], { signal: deliverySignal })
          if(await stopLateDelivery())return{kind:'stopped',workId:specId,text:`${specId} stopped; waiting for resume.`}
        await recordDelivery(ctx.symphonaiBoard.store, root.id, childId, entry.id, role === 'implementer' ? 'spec' : role === 'reviewer' ? 'review request' : 'question', message)
          return { kind: 'activation', subagentId: childId, isNew: false, entryId: entry.id, ...ids, label, description: firstLine(review ? `Review ${review.spec_ids.join(', ')}` : spec?.description ?? question!.question,200) }
        }
        const maxDepth = ctx.subagents.resolveMaxDepth(undefined)
        const started = await ctx.subagents.startActivation({
          provider: 'spawn',
          childId,
          prompt: [{ type: 'text', text: message }],
          parent: root.agent,
          ...(selection?.agentOptions ? { agentOptions: selection.agentOptions } : {}),
          agentPreset: role,
          ...(maxDepth === undefined ? {} : { maxDepth }),
          ...(workspace ? { cwd: workspace } : spec?.cwd === undefined ? {} : { cwd: spec.cwd }),
          label,
          signal: deliverySignal,
          delivery: 'parent',
        })
        if(await stopLateDelivery())return{kind:'stopped',workId:specId,text:`${specId} stopped; waiting for resume.`}
        await recordDelivery(ctx.symphonaiBoard.store, root.id, childId, entry.id, role === 'implementer' ? 'spec' : role === 'reviewer' ? 'review request' : 'question', message)
        void started.result.then(async result => {
          const text = result.output.filter(block => block.type === 'text').map(block => block.text).join('\n').slice(0, 20000)
          await revise(root.id, childId, entry.id, value => ({ ...value, stop_reason: result.stopReason, ...(text ? { unformatted: text } : {}) }))
        }, async () => { await revise(root.id, childId, entry.id, value => ({ ...value, error: 'Agent activation failed.' })) })
          .catch(() => { ctx.logger.warn('Could not save the agent completion fallback.') })
        return { kind: 'activation', subagentId: started.childId, isNew: true, entryId: entry.id, ...ids, label, description: firstLine(review ? `Review ${review.spec_ids.join(', ')}` : spec?.description ?? question!.question,200) }
      } catch (error) {
        if (ctx.symphonaiBoard.stops.isHeld(root.id)) {
          await revise(root.id, childId, entry.id, value => ({ ...value, stopped: true }))
          if (spec)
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
          error: review ? 'Review delivery failed.' : question ? 'Question delivery failed.' : 'Spec delivery failed.',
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
