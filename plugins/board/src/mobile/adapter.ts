import { randomUUID } from 'node:crypto'
import { IncomingMessage, ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { basename } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionCreateRequest, SessionPromptRequest, SessionSummary, SessionWireEvent } from '@deepseek-ai/dsh-api-session-controller'
import { phaseName, roadmapHandler, type RoadmapWorkView } from '../roadmap.js'
import { roadmapWork, type RoadmapWork } from '../read-work.js'
import { specMessage } from '../messages.js'
import { directChildren } from '../children.js'
import { memoryHandler, type MemoryView } from '../memory.js'
import { conversationUsage, type PriceOverride } from '../usage.js'
import { entryId, entryTitle, teamSlots, visibleSlots, workCard, workRoster } from '../work-card.js'
import { tokenFields } from '../prices.js'
import { decisionHandler, pendingFor } from '../decide.js'
import type { PendingDecision } from '../work.js'
import type { BoardService } from '../index.js'
import type { handleDecisions } from './decisions.js'
import { MobileError, type MobileData, type MobileChange, type MobileRequest, type PushEvent } from './api.js'

type Registry = { archivedSessionIds: readonly SessionId[]; list(): { id: string; title: string; sessionIds: readonly SessionId[] }[] }
import { agentName, asksPerson, roadmapWorkState, usageAmount, usageLine, usagePlan, type Agents, type Conversation, type ConversationPanel, type ModelCatalog, type PhaseDetail, type PhoneDecision,
  type Preview, type Roadmap, type RoadmapSpec, type SpecDetail, type TeamSlot, type Transcript, type TranscriptItem, type TurnActivity, type Workspace } from './protocol.js'
export type { Preview } from './protocol.js'

const ungrouped = 'ungrouped'
const dict = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const string = (value: unknown) => typeof value === 'string' ? value : undefined
const clean = (text: string | undefined, limit = 600) => text?.slice(0, limit)
const messageText = (value: unknown): string => typeof value === 'string' ? value : Array.isArray(value)
  ? value.map(part => dict(part)).filter(part => part.type === 'text' && typeof part.text === 'string').map(part => part.text).join('') : ''

function conversationOwner(rows: readonly SessionSummary[], archived: ReadonlySet<SessionId>) {
  const byId = new Map<string, SessionSummary>(rows.map(row => [row.sessionId, row]))
  return (session: string): string => {
    let row = byId.get(session)
    const visited = new Set<string>()
    while (row?.origin === 'subagent') {
      const parent = row.parentSessionId
      if (!parent || visited.has(parent)) return session
      visited.add(parent)
      row = byId.get(parent)
    }
    return row && !archived.has(row.sessionId) ? row.sessionId : session
  }
}

function transcript(events: readonly { event: SessionWireEvent }[]) {
  const items = new Map<string, TranscriptItem>()
  const activity = new Map<number, TurnActivity>()
  let activeTurn: number | undefined
  for (const { event } of events) {
    const data = dict(event.data)
    const time = event.time
    const id = `event-${event.seq}`
    if (event.type === 'turn/start' && typeof data.turn === 'number') activeTurn = data.turn
    const turn = typeof data.turn === 'number' ? data.turn : activeTurn
    const facts = turn === undefined ? undefined : activity.get(turn) ?? { turn, human: false, agentStarted: false, question: false }
    if (facts) activity.set(facts.turn, facts)
    if (event.type === 'user/message') {
      const source = dict(data.source).kind
      if (facts && (source === 'user' || source === 'user-question-reply')) facts.human = true
      if (facts && source === 'user-question-reply') facts.question = true
      if (facts && ['agent-message', 'subagent-settled', 'symphonai-review', 'symphonai-queue'].includes(String(source))) facts.agentStarted = true
      const text = messageText(data.content)
      if (text && (source === undefined || source === 'user' || source === 'retry')) items.set(id, { id, time, text, turn, kind: 'user' })
      if (text && source === 'agent-message') items.set(id, { id, time, text, turn, kind: 'agent' })
    } else if (event.type === 'assistant/message') {
      const text = messageText(dict(data.message).content)
      if (facts && asksPerson(text)) facts.question = true
      if (text) items.set(id, { id, time, text, turn, kind: 'assistant' })
    } else if (event.type === 'tool/call' || event.type === 'tool/result' || event.type === 'tool/ptc-dispatch-start' || event.type === 'tool/ptc-dispatch') {
      const subcall = event.type === 'tool/ptc-dispatch-start' || event.type === 'tool/ptc-dispatch'
      const result = subcall ? data : dict(data.message)
      const call = string(subcall ? data.subCallId : data.callId ?? result.callId ?? result.toolCallId)
      if (!call) continue
      const key = 'tool-' + call
      const previous = items.get(key)
      const name = clean(string(data.name ?? result.name ?? result.toolName), 100) ?? previous?.name ?? 'Tool'
      if (name === 'agent' || name === 'wait_agent' || name === 'wait_work') continue
      if (facts && (name === 'ask_user_question' || name === 'request_approval')) facts.question = true
      const state = event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start' ? 'running' : result.isError ? 'failed' : 'finished'
      let summary = previous?.summary
      const args = string(data.arguments)
      if (subcall || args) {
        let input = dict(data.arguments)
        if (!subcall && args) {
          try { input = dict(JSON.parse(args)) } catch { /* Keep incomplete arguments as text. */ }
        }
        const label = string(input.command ?? input.path ?? input.query ?? input.description)
        summary = clean(label ?? (subcall ? JSON.stringify(data.arguments) : args), 100)?.replace(/\s+/g, ' ')
      }
      const output = messageText(result.content)
      items.set(key, { id: key, time: previous?.time ?? time, turn, kind: 'tool', name, summary, state, excerpt: clean(output, 4000) })
    }
    if (event.type === 'turn/end') activeTurn = undefined
  }
  return { items: [...items.values()], activity: [...activity.values()] }
}

async function applyBoardAnswer(ctx: Context, item: PendingDecision, body: Record<string, unknown>) {
  const answer = dict(body.answer)
  const selected = answer.selected
  if (!Array.isArray(selected) || selected.length !== 1 || typeof selected[0] !== 'string') throw new MobileError(400, 'Choose an offered answer.')
  if (answer.custom !== undefined && typeof answer.custom !== 'string') throw new MobileError(400, 'Enter a valid answer.')
  const bytes = Buffer.from(JSON.stringify({ kind: 'answer', session: item.session, key: item.key, selected, custom: answer.custom }))
  const socket = new Socket()
  const request = new IncomingMessage(socket)
  request.method = 'POST'
  request.headers['content-type'] = 'application/json'
  request.push(bytes)
  request.push(null)
  const response = new ServerResponse(request)
  try {
    await decisionHandler(ctx, () => undefined)(request, response)
    if (response.statusCode === 409) throw new MobileError(409, 'Decision is no longer pending.')
    if (response.statusCode !== 200) throw new MobileError(400, 'The answer was refused.')
  } finally { request.destroy(); socket.destroy() }
}

async function boardResponse<T>(handler: ReturnType<typeof memoryHandler>, url: string, body?: object) {
  const socket = new Socket()
  const request = new IncomingMessage(socket)
  request.url = url
  request.method = body ? 'POST' : 'GET'
  request.headers['content-type'] = 'application/json'
  if (body) request.push(Buffer.from(JSON.stringify(body)))
  request.push(null)
  const response = new ServerResponse(request)
  let result: T | undefined
  response.end = ((chunk: string) => {
    if (response.statusCode === 200) result = JSON.parse(chunk) as T
    return response
  }) as typeof response.end
  try {
    await handler(request, response)
    if (result === undefined) throw new MobileError(response.statusCode, 'Conversation data unavailable.')
    return { result, offline: response.getHeader('X-SymphonAI-Home-Offline') === '1' }
  } finally { request.destroy(); socket.destroy() }
}

export function mobileData(ctx: Context, previews: () => Promise<Preview[]>, decisions: ReturnType<typeof handleDecisions>,
  computer: PushEvent['computer'], overrides: () => readonly PriceOverride[] = () => []):
  MobileData & { pushEvents(signal: AbortSignal): Promise<PushEvent[]> } {
  const registry = ctx.get('workspaceRegistry') as Registry
  const board: BoardService = ctx.symphonaiBoard
  const memory = memoryHandler(ctx, () => undefined)
  const roadmap = roadmapHandler(ctx, () => undefined)
  const specRow = (row: RoadmapWork): RoadmapSpec => ({ owner: row.session, id: row.id, title: row.title, state: roadmapWorkState[row.state] })
  const streaming = new Map<SessionId, TranscriptItem>()
  const streamNotices = new Map<SessionId, ReturnType<typeof setTimeout>>()
  const firstSeen = new Map<string, number>()
  type Turn = { seq: number; reply: string; question?: boolean }
  type Reply = Turn & { end: number; outcome?: { state?: PushEvent['state']; reveal?: string } }
  const turns = new Map<SessionId, Turn>()
  const replies = new Map<SessionId, Reply[]>()
  const firstTurn = Date.now()
  const pushLifetime = 86_400_000
  const listeners = new Set<(event: MobileChange) => void>()
  let check: ReturnType<typeof setInterval> | undefined
  let revision: string | undefined
  let previewRevision: string | undefined
  let checking = false
  const emit = (event: MobileChange) => { for (const listener of listeners) listener(event) }
  const summaries = (signal: AbortSignal) => ctx.sessionController.list({}, signal).then(result => result.items)
  const pending = async (signal: AbortSignal, listed?: readonly SessionSummary[]) => {
    const rows = listed ?? await summaries(signal)
    const active = rows.flatMap(row => pendingFor(row.sessionId).map(item => ({ row, item })))
    for (const id of firstSeen.keys()) if (!active.some(({ item }) => item.key === id)) firstSeen.delete(id)
    return Promise.all(active.map(async ({ row, item }) => {
      if (!firstSeen.has(item.key)) firstSeen.set(item.key, Date.now())
      const snapshot = await board.store.read(item.session)
      const entry = snapshot.agents.flatMap(agent => agent.entries).find(value => value.id === item.item || value.plan_id === item.item)
      const phaseRun = snapshot.phaseRuns?.find(value => value.id === item.item)
      const plan = entry?.plan
      return { item, data: {
        id: item.key, session: item.session,
        conversation: row.projections?.values.title ?? 'Conversation', time: firstSeen.get(item.key)!,
        kind: plan ? 'plan' : phaseRun ? 'merge' : 'question', title: plan?.summary ?? item.question,
        detail: phaseRun?.reason,
        specs: plan?.drafts.map(draft => draft.description) ?? [], options: item.options,
        custom: item.custom, multi: false, customOption: item.custom ? 'Keep planning' : undefined,
      } satisfies PhoneDecision }
    }))
  }
  const watch = () => {
    if (checking) return
    checking = true
    void (async () => {
      const [decisions, ports] = await Promise.all([pending(AbortSignal.timeout(1700)), previews()])
      const next = JSON.stringify(decisions.map(value => value.data.id).sort())
      const nextPreviews = JSON.stringify(ports)
      if (revision !== undefined && next !== revision) emit({ type: 'decision.changed' })
      if (previewRevision !== undefined && nextPreviews !== previewRevision) emit({ type: 'previews.changed' })
      revision = next
      previewRevision = nextPreviews
    })().catch(() => {}).finally(() => { checking = false })
  }
  const conversation = (id: string) => id as SessionId
  async function prompt(id: SessionId, body: Record<string, unknown>, signal: AbortSignal) {
    const text = string(body.text)
    if (!text?.trim()) throw new MobileError(400, 'Enter a message.')
    const requestId = (string(body.requestId) ?? randomUUID()) as SessionPromptRequest['requestId']
    if (!/^[a-z0-9_-]{1,100}$/i.test(requestId)) throw new MobileError(400, 'Invalid request identity.')
    return ctx.sessionController.prompt({ sessionId: id, requestId, mode: 'queue', content: [{ type: 'text', text }] }, signal)
  }
  const agentRows = async (root: string, signal: AbortSignal): Promise<Agents> => {
    const snapshot = await board.store.read(root)
    const [catalog, slotModels] = await Promise.all([
      directChildren(ctx, root, signal).catch(() => []),
      board.roles.slotModels(root, snapshot),
    ])
    const saved = snapshot.agents
    const roster = workRoster(root, saved, catalog)
    const limits = board.roles.settings()
    const offered = new Set(decisions.list().map(item => item.session))
    const live = new Map(await Promise.all([root, ...roster.map(agent => agent.id)].map(async id => {
      const sessionId = conversation(id)
      const active = ctx.agents.get(sessionId)
      const status = active && await ctx.sessionController.state({ sessionId }, signal).catch(() => undefined)
      return [id, { running: status?.running ?? active?.status === 'running',
        waiting: Boolean(status?.pendingInput.length || offered.has(id) || (id === root && pendingFor(sessionId).length)) }] as const
    })))
    const leader = live.get(root)!
    const agents = roster.map(agent => {
      const { running, waiting } = live.get(agent.id)!
      const working = running || waiting
      const { state, label, work } = workCard(agent.entry, running, waiting)
      return { ...agent, title: agentName(agent), state: working ? state : 'idle', label: working ? label : undefined,
        spec: working ? work?.title : undefined, workId: working ? work?.id : undefined,
        since: working ? agent.entry?.created_at ?? agent.createdAt : undefined, running, working }
    })
    const visible = visibleSlots(agents, { implementer: limits.implementer.limit })
    const slots: TeamSlot[] = teamSlots(visible, limits.implementer.limit, number => ({
      id: `slot-${number}`, role: 'implementer' as const, number, replaced: false, working: false, entry: undefined, createdAt: undefined,
      title: 'Implementer', state: 'idle' as const, label: undefined, spec: undefined, workId: undefined, since: undefined, running: false,
    })).map(({ number, title, state, label, spec, workId, since, running, editable }) => ({
      number, title, editable, model: slotModels[String(number)] ?? '', state, label, spec, workId, since, running,
    }))
    return { stopped: snapshot.stop?.active, agents: [{ id: root, title: 'Leader', ...workCard(undefined, leader.running, leader.waiting),
      running: leader.running }, ...visible.map(({ id, title, state, label, spec, workId, since, running }) => ({ id, title, state, label, spec, workId, since, running }))], slots, phaseRuns: await Promise.all((snapshot.phaseRuns ?? []).map(async phaseRun => {
      const plan = snapshot.agents.flatMap(agent => agent.entries).find(entry => entry.plan_id === phaseRun.plan_id)
      const name = await phaseName(phaseRun.phase, phaseRun.branch)
      const title = name === phaseRun.branch ? plan?.plan?.summary ?? name : [name, phaseRun.phase?.title].filter(Boolean).join(' ')
      return { id: phaseRun.id, title, state: phaseRun.state,
        specs: saved.flatMap(agent => agent.entries.filter(entry => entry.spec && entry.batch_id === phaseRun.batch_id).map(entry => {
          const status = live.get(agent.id)
          const current = entry === agent.entries.at(-1)
          const { state } = workCard(entry, current && Boolean(status?.running), current && Boolean(status?.waiting))
          return { id: entryId(entry), title: entryTitle(entry), state }
        })) }
    })) } satisfies Agents
  }
  async function request(input: MobileRequest, catalog?: Awaited<ReturnType<typeof summaries>>): Promise<unknown> {
    const { method, path, query, signal, body = {} } = input
    const [area, target, action] = path
    if (method === 'GET') {
      if (area === 'registry' && path.length === 1) {
        const workspaces = [...registry.list().map(workspace => ({ id: workspace.id, title: workspace.title })),
          { id: ungrouped, title: 'Without a workspace' }]
        const entries = []
        const all = await summaries(signal)
        for (const workspace of workspaces) {
          const listed = await request({ ...input, path: ['workspaces', workspace.id, 'conversations'] }, all) as { conversations: unknown[] }
          entries.push({ ...workspace, conversations: listed.conversations })
        }
        return { workspaces: entries }
      }
      if (area === 'workspaces' && path.length === 1) {
        return { workspaces: [...registry.list().map(workspace => ({ id: workspace.id, title: workspace.title })), { id: ungrouped, title: 'Without a workspace' }] satisfies Workspace[] }
      }
      if (area === 'workspaces' && action === 'conversations' && path.length === 3) {
        const workspaces = registry.list()
        const workspace = workspaces.find(row => row.id === target)
        if (!workspace && target !== ungrouped) throw new MobileError(404, 'Workspace not found.')
        const assigned = new Set(workspace?.sessionIds ?? workspaces.flatMap(row => [...row.sessionIds]))
        const hidden = new Set(registry.archivedSessionIds)
        const all = catalog ?? await summaries(signal)
        const owner = conversationOwner(all, hidden)
        const rows = all.filter(row => !row.blank && row.origin !== 'subagent' && !hidden.has(row.sessionId) &&
          (workspace ? assigned.has(row.sessionId) : !assigned.has(row.sessionId)))
        const visible = new Set<string>(rows.map(row => row.sessionId))
        const related = all.map(row => ({ row, owner: owner(row.sessionId) })).filter(row => visible.has(row.owner))
        const waiting = new Set(decisions.list().map(item => owner(item.session)))
        const running = new Map(await Promise.all(related.map(async ({ row, owner }) => {
          const state = row.agentAvailable ? await ctx.sessionController.state({ sessionId: row.sessionId }, signal).catch(() => undefined) : undefined
          if (state?.pendingInput.length || pendingFor(row.sessionId).length) waiting.add(owner)
          return [row.sessionId, state?.running ?? row.running] as const
        })))
        return { conversations: rows.map(row => ({
          id: row.sessionId, title: string(row.projections?.values.title) ?? (row.cwd ? basename(row.cwd) : 'Conversation'),
          running: running.get(row.sessionId) ?? row.running, waiting: waiting.has(row.sessionId), updatedAt: row.updatedAt,
        } satisfies Conversation)) }
      }
      if (area === 'conversations' && path.length === 2) {
        const sessionId = conversation(target)
        const parent = query.get('parent')
        if (parent !== null && !/^[a-zA-Z0-9_-]{1,200}$/.test(parent)) throw new MobileError(400, 'Invalid parent.')
        const before = query.get('before')
        if (before !== null && (!/^\d+$/.test(before) || !Number.isSafeInteger(Number(before)))) throw new MobileError(400, 'Invalid cursor.')
        const address = parent === null ? { kind: 'session' as const, sessionId } : {
          kind: 'subagent' as const, childSessionId: sessionId, parentSessionId: conversation(parent), mode: 'unknown' as const,
        }
        const page = await ctx.sessionController.events({ address, beforeSeq: before === null ? undefined : Number(before), maxMessages: 30 }, signal)
        const state = parent === null ? await ctx.sessionController.state({ sessionId }, signal).catch(() => undefined) : undefined
        return { ...transcript(page.records), before: page.hasMore ? String(page.records[0]?.event.seq ?? '') : undefined,
          running: state?.running ?? false, live: before === null ? streaming.get(sessionId) : undefined } satisfies Transcript
      }
      if (area === 'panel' && path.length === 2) {
        const root = conversation(target)
        const [recall, cost] = await Promise.all([
          boardResponse<MemoryView>(memory, '/symphonai/memory?session=' + encodeURIComponent(root)).catch(() => undefined),
          board.store.read(root).then(snapshot => conversationUsage(ctx, root, snapshot, overrides())).catch(() => undefined),
        ])
        return { memory: recall?.result, memoryOffline: recall?.offline,
          cost: cost && (() => {
            const totalTokens = tokenFields.reduce((sum, field) => sum + cost.total[field], 0)
            return usageLine(totalTokens, cost.total.estimated, usagePlan(totalTokens, cost.total.planTokens, cost.total.steps, cost.total.planSteps))
          })() } satisfies ConversationPanel
      }
      if (area === 'roadmap' && path.length === 2) {
        const { result } = await boardResponse<RoadmapWorkView>(roadmap, '/symphonai/roadmap?session=' + encodeURIComponent(target))
        return {
          phases: result.phases.map(phase => ({
            owner: phase.runs?.at(-1)?.session ?? target, id: phase.phaseRun?.id, title: `Phase ${phase.position} ${phase.title}`,
            description: phase.gives, state: phase.state === 'Done' || phase.state === 'Ready to merge' ? 'Done' :
              phase.state === 'Running' || phase.phaseRun && phase.state !== 'Planned' ? 'Running' : 'Planned',
            specs: (result.work[phase.key] ?? []).filter(row => row.kind === 'spec').map(specRow),
          })),
          other: result.other.filter(row => row.kind === 'spec').map(specRow),
        } satisfies Roadmap
      }
      if (area === 'specs' && path.length === 3) {
        const snapshot = await board.store.read(target)
        const saved = snapshot.agents.flatMap(agent => agent.entries)
        const entries = [...saved, ...(snapshot.queue ?? []).map(item => item.entry).filter(entry => !saved.some(item => item.id === entry.id))]
        const entry = entries.find(item => item.spec_id === path[2])
        if (!entry?.spec) throw new MobileError(404, 'Spec unavailable.')
        const report = entry.report
        return { ...specMessage(entry, entries), summary: report?.summary, criteria: report?.criteria } satisfies SpecDetail
      }
      if (area === 'phases' && path.length === 3) {
        const root = conversation(target)
        const snapshot = await board.store.read(root)
        const phase = snapshot.phaseRuns?.find(run => run.id === path[2])
        if (!phase) throw new MobileError(404, 'Phase unavailable.')
        const entries = snapshot.agents.flatMap(agent => agent.entries.filter(entry => entry.spec && entry.batch_id === phase.batch_id))
          .sort((left, right) => Number(left.draft_id?.split('.')[1] ?? Infinity) - Number(right.draft_id?.split('.')[1] ?? Infinity))
        const rows = new Map(roadmapWork(ctx, root, snapshot).map(({ row }) => [row.id, row]))
        const specs = entries.flatMap(entry => {
          const row = entry.spec_id && rows.get(entry.spec_id)
          return row ? [specRow(row)] : []
        })
        const title = [await phaseName(phase.phase, phase.branch), phase.phase?.title].filter(Boolean).join(' ')
        const usage = await conversationUsage(ctx, root, snapshot, overrides()).then(result => result.phaseRuns[phase.id]).catch(() => undefined)
        const number = new Intl.NumberFormat('en-US')
        const totalTokens = (total: NonNullable<typeof usage> | NonNullable<typeof usage>['byRoleModel'][number]) =>
          tokenFields.reduce((sum, field) => sum + total[field], 0)
        const plan = (total: NonNullable<typeof usage> | NonNullable<typeof usage>['byRoleModel'][number]) =>
          usagePlan(totalTokens(total), total.planTokens, total.steps, total.planSteps)
        const cost = (total: NonNullable<typeof usage>) => usageLine(totalTokens(total), total.estimated, plan(total))
        const cells = (total: NonNullable<typeof usage> | NonNullable<typeof usage>['byRoleModel'][number]) =>
          [...tokenFields.map(field => number.format(total[field])), usageAmount(total.estimated, plan(total))]
        return { title, specs, state: phase.state === 'kept' ? 'Done' : 'Running', actions: phase.state === 'kept' && !phase.merged && !phase.left,
          cost: usage && cost(usage), costs: usage && [...usage.byRoleModel.map(row => [row.role, row.model, ...cells(row)]),
            ['Total', '', ...cells(usage)]] } satisfies PhaseDetail
      }
      if (area === 'decisions' && path.length === 1) {
        const rows = await summaries(signal)
        const title = new Map<string, string>(rows.map(row => [row.sessionId, string(row.projections?.values.title) ?? 'Conversation']))
        const owner = conversationOwner(rows, new Set(registry.archivedSessionIds))
        const displayOwner = <T extends { session: string; conversation: string }>(row: T) => {
          const session = owner(row.session)
          return { ...row, session, conversation: session === row.session ? row.conversation : title.get(session) ?? 'Conversation' }
        }
        return { decisions: [...(await pending(signal, rows)).map(({ data }) => displayOwner(data)),
          ...decisions.list().map(row => displayOwner({ ...row, conversation: title.get(row.session) ?? 'Conversation' }))] }
      }
      if (area === 'agents' && path.length === 1) {
        if (query.get('running') === '1') {
          const rows = await summaries(signal)
          const hidden = new Set(registry.archivedSessionIds)
          const owner = conversationOwner(rows, hidden)
          const roots = new Set(rows.filter(row => row.origin === 'subagent' && ctx.agents.get(row.sessionId)?.status === 'running')
            .map(row => owner(row.sessionId)).filter(id => !hidden.has(conversation(id))))
          return { agents: (await Promise.all([...roots].map(async root =>
            (await agentRows(root, signal)).agents.filter(agent => agent.id !== root && agent.running).map(agent => ({ ...agent, parent: root }))
          ))).flat(), phaseRuns: [] } satisfies Agents
        }
        const root = query.get('conversation')
        if (!root || !/^[a-zA-Z0-9_-]{1,200}$/.test(root)) throw new MobileError(400, 'Choose a conversation.')
        return agentRows(root, signal)
      }
      if (area === 'models' && path.length === 1) {
        const planUsage = query.get('usage') === '1'
        const directory = await board.roles.catalog({ planUsage, signal })
        return {
          models: directory.models.map(({ provider, model, name, providerName }) => ({ provider, model, name, providerName })),
          partial: directory.partial,
          ...(directory.planUsage ? { planUsage: directory.planUsage } : {}),
        } satisfies ModelCatalog
      }
      if (area === 'previews' && path.length === 1) return { previews: await previews() }
    } else {
      if (area === 'conversations' && path.length === 1) {
        const text = string(body.text)
        const workspace = string(body.workspace)
        if (!text?.trim()) throw new MobileError(400, 'Enter a message.')
        if (workspace !== ungrouped && !registry.list().some(row => row.id === workspace)) throw new MobileError(404, 'Workspace not found.')
        const selection = workspace === ungrouped ? undefined : workspace as SessionCreateRequest['workspaceId']
        const { sessionId } = await ctx.sessionController.create({ workspaceId: selection })
        await prompt(sessionId, body, signal)
        emit({ type: 'list.changed' })
        return { id: sessionId }
      }
      if (area === 'conversations' && path.length === 3 && action === 'messages') return prompt(conversation(target), body, signal)
      if (area === 'conversations' && path.length === 3 && action === 'stop') return ctx.sessionController.cancel({ sessionId: conversation(target) })
      if (area === 'conversations' && path.length === 3 && action === 'slots') {
        const slot = body.slot
        const model = body.model
        const validRoute = model === '' || (model !== null && typeof model === 'object' && !Array.isArray(model) &&
          typeof (model as Record<string, unknown>).provider === 'string' && String((model as Record<string, unknown>).provider).length > 0 &&
          typeof (model as Record<string, unknown>).model === 'string' && String((model as Record<string, unknown>).model).length > 0)
        if (typeof slot !== 'number' || !Number.isInteger(slot) || slot < 1 || slot > board.roles.settings().implementer.limit || !validRoute) {
          throw new MobileError(400, 'Invalid slot model.')
        }
        const chosen = model === '' ? '' : { provider: String((model as Record<string, unknown>).provider), model: String((model as Record<string, unknown>).model) }
        return { slot_models: await board.roles.setSlotModel(conversation(target), slot, chosen) }
      }
      if (area === 'memory' && path.length === 2) {
        const { result } = await boardResponse<MemoryView>(memory, '/symphonai/memory', { ...body, session: conversation(target) })
        return result
      }
      if (area === 'phases' && path.length === 3 && (body.kind === 'merge' || body.kind === 'leave')) {
        const { result } = await boardResponse(decisionHandler(ctx, () => undefined), '/symphonai/decide', {
          kind: body.kind, session: conversation(target), phaseRun: path[2],
        })
        emit({ type: 'agents.changed' })
        return result
      }
      if (area === 'decisions' && path.length === 2) {
        if (await decisions.answer(target, body.answer)) return { ok: true }
        const found = (await pending(signal)).find(row => row.item.key === target)
        if (!found) throw new MobileError(409, 'Decision is no longer pending.')
        await applyBoardAnswer(ctx, found.item, body)
        emit({ type: 'decision.changed' })
        return { ok: true }
      }
    }
    throw new MobileError(404, 'Route not found.')
  }
  function rememberQuestions() {
    const live = decisions.list()
    for (const [session, turn] of turns) {
      if (turn.question) continue
      if (pendingFor(session).length || live.some(item => item.session === session)) turn.question = true
    }
  }

  async function pushEvents(signal: AbortSignal): Promise<PushEvent[]> {
    rememberQuestions()
    const archived = new Set(registry.archivedSessionIds)
    const cutoff = Date.now() - pushLifetime
    for (const [session, items] of replies) {
      const recent = items.filter(item => item.end >= cutoff)
      if (recent.length) replies.set(session, recent)
      else replies.delete(session)
    }
    const rows = (await summaries(signal)).filter(row => row.origin !== 'subagent' && !archived.has(row.sessionId) &&
      (turns.has(row.sessionId) || replies.has(row.sessionId)))
    const live = decisions.list()
    return (await Promise.all(rows.map(async row => {
      const session = row.sessionId
      const title = row.projections?.values.title ?? 'Conversation'
      const event = (turn: Turn, reply: string, state?: PushEvent['state'], reveal?: string): PushEvent =>
        ({ key: `${computer}:${session}:turn:${turn.seq}`, title, state, reply: reply.slice(0, 4000), computer, session, reveal })
      const events: PushEvent[] = []
      const turn = turns.get(session)
      if (turn?.question) {
        const boardQuestion = pendingFor(session)[0]
        const question = boardQuestion?.question ?? live.find(item => item.session === session)?.title
        if (question) events.push(event(turn, question, 'Question', boardQuestion?.item))
      }
      const completed = replies.get(session)
      if (completed?.length) {
        const { phaseRuns = [] } = await board.store.read(session)
        for (const item of completed) {
          if (!item.outcome) {
            const problem = phaseRuns.find(phase => phase.state === 'needs_attention')
            const done = phaseRuns.find(phase => phase.state === 'kept' && phase.finished_at !== undefined &&
              phase.finished_at >= Math.max(firstTurn, cutoff) && phase.finished_at <= item.end &&
              !completed.some(other => other.outcome?.reveal === phase.id && other.outcome.state === 'Done'))
            item.outcome = { state: problem ? 'Problem' : done ? 'Done' : undefined, reveal: (problem ?? done)?.id }
          }
          const { state, reveal } = item.outcome
          if (state !== 'Problem' || phaseRuns.some(phase => phase.id === reveal && phase.state === 'needs_attention'))
            events.push(event(item, item.reply, state, reveal))
        }
      }
      return events
    }))).flat()
  }
  return { request, pushEvents, subscribe(listener) {
    listeners.add(listener)
    const dispose = [decisions.subscribe(() => { rememberQuestions(); emit({ type: 'decision.changed' }) }),
      ctx.on('user-questions/request', (_request, next) => {
        rememberQuestions()
        return next()
      }, { prepend: true }),
      ctx.on('symphonai/board-changed', session => { emit({ type: 'decision.changed', session }); emit({ type: 'agents.changed', session }) }), ctx.on('agent/assistant-stream', ({ agent, frame }) => {
      const id = agent.session.id
      if (frame.type === 'start') {
        streaming.set(id, { id: 'live-' + frame.attemptId, time: Date.now(), kind: 'assistant', text: '' })
        return
      }
      if (frame.type === 'end') {
        clearTimeout(streamNotices.get(id))
        streamNotices.delete(id)
        streaming.delete(id)
        emit({ type: 'conversation.changed', session: id })
        return
      }
      const row = streaming.get(id)
      if (!row || frame.chunk.type !== 'text-delta') return
      streaming.set(id, { ...row, text: row.text + frame.chunk.text })
      if (!streamNotices.has(id)) streamNotices.set(id, setTimeout(() => {
        streamNotices.delete(id)
        emit({ type: 'conversation.changed', session: id })
      }, 150))
    }, { global: true }), ctx.on('session/event', (session, event) => {
      if (event.type === 'turn/start' && session.header.origin !== 'subagent') {
        const agent = ctx.agents.get(session.id)
        if (agent && ctx.agentPresets.composedPreset(agent.ctx) === 'leader') {
          turns.set(session.id, { seq: event.seq, reply: '' })
        }
      }
      const turn = turns.get(session.id)
      if (turn && event.type === 'assistant/message') {
        const text = messageText(dict(dict(event.data).message).content).trim()
        if (text) turn.reply = (turn.reply ? turn.reply + '\n\n' + text : text).slice(0, 4000)
      }
      if (turn && event.type === 'turn/end') {
        turns.delete(session.id)
        if (!turn.question) {
          const items = replies.get(session.id) ?? []
          items.push({ ...turn, end: event.time })
          replies.set(session.id, items)
        }
      }
      if (['user/message', 'assistant/message', 'tool/call', 'tool/result', 'tool/ptc-dispatch-start', 'tool/ptc-dispatch', 'turn/end'].includes(event.type)) {
        emit({ type: 'conversation.changed', session: session.id })
      }
    }), ctx.on('api-session/status', session => {
      emit({ type: 'list.changed', session })
      emit({ type: 'conversation.changed', session })
      emit({ type: 'agents.changed' })
    }), ctx.on('api-session/activity', session => { emit({ type: 'list.changed', session }) }),
    ctx.on('api-session/added', () => { emit({ type: 'list.changed' }) }), ctx.on('api-session/removed', () => { emit({ type: 'list.changed' }) })]
    check ??= setInterval(watch, 2000)
    check.unref()
    return () => {
      listeners.delete(listener)
      for (const off of dispose) off()
      if (!listeners.size) {
        clearInterval(check)
        check = undefined
        for (const timer of streamNotices.values()) clearTimeout(timer)
        streamNotices.clear()
        streaming.clear()
        turns.clear()
        replies.clear()
      }
    }
  } }
}
