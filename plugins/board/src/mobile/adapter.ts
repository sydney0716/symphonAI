import { randomUUID } from 'node:crypto'
import { IncomingMessage, ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { basename } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionCreateRequest, SessionPromptRequest, SessionSummary, SessionWireEvent } from '@deepseek-ai/dsh-api-session-controller'
import { phaseName } from '../roadmap.js'
import { decisionHandler, pendingFor } from '../decide.js'
import type { PendingDecision } from '../work.js'
import type { BoardService } from '../index.js'
import type { handleDecisions } from './decisions.js'
import { MobileError, type MobileData, type MobileChange, type MobileRequest, type PushEvent } from './api.js'

type Registry = { archivedSessionIds: readonly SessionId[]; list(): { id: string; title: string; sessionIds: readonly SessionId[] }[] }
import type { Agents, Conversation, PhoneDecision, Preview, Transcript, TranscriptItem, Workspace } from './protocol.js'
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
  for (const { event } of events) {
    const data = dict(event.data)
    const time = event.time
    const id = `event-${event.seq}`
    if (event.type === 'user/message') {
      const source = dict(data.source).kind
      if (source !== undefined && source !== 'user' && source !== 'retry') continue
      const text = messageText(data.content)
      if (text) items.set(id, { id, time, text, kind: 'user' })
    } else if (event.type === 'assistant/message') {
      const text = messageText(dict(data.message).content)
      if (text) items.set(id, { id, time, text, kind: 'assistant' })
    } else if (event.type === 'tool/call' || event.type === 'tool/result') {
      const result = dict(data.message)
      const call = string(data.callId ?? result.callId ?? result.toolCallId)
      if (!call) continue
      const key = 'tool-' + call
      const previous = items.get(key)
      const name = clean(string(data.name ?? result.name ?? result.toolName), 100) ?? previous?.name ?? 'Tool'
      const state = event.type === 'tool/call' ? 'running' : result.isError ? 'failed' : 'finished'
      // Tool bodies can contain arbitrary file data. Show the result category only.
      const excerpt = state === 'failed' ? 'The tool returned an error.' : state === 'finished' ? 'The tool completed.' : undefined
      items.set(key, { id: key, time: previous?.time ?? time, kind: 'tool', name, summary: name, state, excerpt })
    } else if (event.type === 'subagent/start' || event.type === 'subagent/end') {
      items.set(id, { id, time, kind: 'agent', text: event.type === 'subagent/start' ? 'Agent started' : 'Agent finished' })
    } else if (event.type === 'turn/error' || (event.type === 'turn/end' && data.status === 'error')) {
      items.set(id, { id, time, kind: 'error', text: 'The turn ended with an error.' })
    }
  }
  return [...items.values()]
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

export function mobileData(ctx: Context, previews: () => Promise<Preview[]>, decisions: ReturnType<typeof handleDecisions>,
  computer: PushEvent['computer']):
  MobileData & { pushEvents(signal: AbortSignal): Promise<PushEvent[]> } {
  const registry = ctx.get('workspaceRegistry') as Registry
  const board: BoardService = ctx.symphonaiBoard
  const streaming = new Map<SessionId, TranscriptItem>()
  const streamNotices = new Map<SessionId, ReturnType<typeof setTimeout>>()
  const firstSeen = new Map<string, number>()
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
        detail: plan?.outcome ?? entry?.question?.context ?? phaseRun?.reason,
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
  const agentRows = async (root: string): Promise<Agents> => {
    const snapshot = await board.store.read(root)
    const state = (agent: typeof snapshot.agents[number], entry: typeof snapshot.agents[number]['entries'][number]) =>
      entry.stopped ? 'stopped' : entry.error ? 'failed' : entry.report ? 'finished'
        : ctx.agents.get(agent.id as SessionId)?.status === 'running' ? 'running' : 'waiting'
    const specTitle = (entry: typeof snapshot.agents[number]['entries'][number] | undefined) => entry?.spec?.description ?? entry?.plan?.summary
    return { agents: snapshot.agents.filter(agent => agent.id !== root).map(agent => {
      const entry = agent.entries.at(-1)
      return { id: agent.id, title: agent.label, role: agent.role, model: agent.model?.name,
        state: entry ? state(agent, entry) : 'idle', spec: specTitle(entry) }
    }), phaseRuns: await Promise.all((snapshot.phaseRuns ?? []).map(async phaseRun => {
      const plan = snapshot.agents.flatMap(agent => agent.entries).find(entry => entry.plan_id === phaseRun.plan_id)
      const name = await phaseName(phaseRun.phase, phaseRun.branch)
      const title = name === phaseRun.branch ? plan?.plan?.summary ?? name : [name, phaseRun.phase?.title].filter(Boolean).join(' ')
      return { id: phaseRun.id, title, state: phaseRun.state,
      specs: snapshot.agents.flatMap(agent => agent.entries.filter(entry => entry.batch_id === phaseRun.batch_id).map(entry => ({
        id: entry.spec_id ?? entry.id, title: specTitle(entry) ?? entry.id, state: state(agent, entry),
      }))) }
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
        const rows = all.filter(row => row.origin !== 'subagent' && !hidden.has(row.sessionId) &&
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
          id: row.sessionId, title: row.blank ? 'New conversation' : string(row.projections?.values.title) ?? (row.cwd ? basename(row.cwd) : 'Conversation'),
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
        return { items: transcript(page.records), before: page.hasMore ? String(page.records[0]?.event.seq ?? '') : undefined, running: state?.running ?? false, live: before === null ? streaming.get(sessionId) : undefined } satisfies Transcript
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
            (await agentRows(root)).agents.filter(agent => agent.state === 'running').map(agent => ({ ...agent, parent: root }))
          ))).flat(), phaseRuns: [] } satisfies Agents
        }
        const root = query.get('conversation')
        if (!root || !/^[a-zA-Z0-9_-]{1,200}$/.test(root)) throw new MobileError(400, 'Choose a conversation.')
        return agentRows(root)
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
  async function pushEvents(signal: AbortSignal): Promise<PushEvent[]> {
    const archived = new Set(registry.archivedSessionIds)
    const rows = (await summaries(signal)).filter(row => !archived.has(row.sessionId))
    const live = decisions.list()
    return (await Promise.all(rows.map(async row => {
      const session = row.sessionId
      const title = row.projections?.values.title ?? 'Conversation'
      const event = (key: string, state: PushEvent['state'], reveal?: string, question?: string): PushEvent =>
        ({ key: `${computer}:${session}:${key}`, title, state, question, computer, session, reveal })
      const events = pendingFor(session).map(item => event(item.key, 'Question', item.item, item.question))
      events.push(...live.filter(item => item.session === session).map(item => event(item.id, 'Question', undefined, item.title)))
      const snapshot = await board.store.read(session)
      for (const phase of snapshot.phaseRuns ?? []) {
        if (phase.state === 'needs_attention') events.push(event(`problem:${phase.id}`, 'Problem', phase.id))
        if (phase.state === 'kept' && (phase.finished_at ?? 0) >= Date.now() - 86_400_000)
          events.push(event(`done:${phase.id}`, 'Done', phase.id))
      }
      return events
    }))).flat()
  }
  return { request, pushEvents, subscribe(listener) {
    listeners.add(listener)
    const dispose = [decisions.subscribe(() => { emit({ type: 'decision.changed' }) }),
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
      if (['user/message', 'assistant/message', 'tool/call', 'tool/result', 'turn/end'].includes(event.type)) {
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
      }
    }
  } }
}
