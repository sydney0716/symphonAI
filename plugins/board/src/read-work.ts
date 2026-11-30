import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fullSpec, fullReport, recordDelivery } from './messages.js'
import { fileSchema, prompt, workAgents, type BoardSnapshot, type Entry, type PhaseLink } from './work.js'
import { validateSessionId } from './store.js'
import { pendingFor } from './decide.js'
import type {} from './index.js'

type Registry = { list(): { sessionIds: readonly SessionId[] }[] }

export async function workspaceLeaders(ctx: Context, session: SessionId) {
  const registry = ctx.get('workspaceRegistry') as Registry | undefined
  const workspace = registry?.list().find(item => item.sessionIds.includes(session))
  const leaders = new Set([session])
  if (workspace) {
    const members = new Set(workspace.sessionIds)
    for (const { header } of await ctx.sessionQuery.listSessions()) {
      if (members.has(header.id) && header.agentPreset === 'leader') leaders.add(header.id)
    }
  }
  return leaders
}

export async function readSavedWork(ctx: Context, session: string): Promise<BoardSnapshot | 'unreadable' | undefined> {
  try {
    const file = join(ctx.symphonaiBoard.store.directory, validateSessionId(session) + '.json')
    return fileSchema.parse(JSON.parse(await readFile(file, 'utf8')))
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    return 'unreadable'
  }
}

export type RoadmapWork = {
  session: string
  id: string
  title: string
  kind: 'plan' | 'spec' | 'review'
  state: 'running' | 'waiting' | 'completed' | 'failed' | 'idle'
  date?: number
}

export function roadmapWork(ctx: Context, session: string, snapshot: BoardSnapshot) {
  const entries = snapshot.agents.flatMap(agent => agent.entries.map(entry => ({
    entry, running: entry === agent.entries.at(-1) && ctx.agents.get(agent.id as SessionId)?.status === 'running', queued: false,
  })))
  const saved = new Set(entries.map(({ entry }) => entry.id))
  for (const { entry, state } of snapshot.queue ?? []) {
    if (state !== 'delivered' && state !== 'removed' && !saved.has(entry.id)) entries.push({ entry, running: false, queued: true })
  }
  const byId = new Map(entries.map(({ entry }) => [entry.spec_id ?? entry.plan_id, entry]))
  const loops = new Map(snapshot.loops?.map(loop => [loop.id, loop.phase]))
  const pending = new Set(pendingFor(session).map(item => item.item))
  const phaseLinks = (entry: Entry, seen = new Set<string>()): PhaseLink[] => {
    if (seen.has(entry.id)) return []
    const direct = entry.phase ?? (entry.loop_id ? loops.get(entry.loop_id) : undefined)
    if (direct) return [direct]
    seen.add(entry.id)
    const refs = [entry.draft_id?.split('.')[0], entry.follows, ...entry.review?.spec_ids ?? []]
    return refs.flatMap(id => {
      const parent = id ? byId.get(id) : undefined
      return parent ? phaseLinks(parent, seen) : []
    })
  }
  return entries.flatMap(({ entry, running, queued }) => {
    const id = entry.spec_id ?? entry.review_id ?? entry.plan_id
    if (!id || !(entry.spec || entry.review || entry.plan)) return []
    const kind = entry.spec ? 'spec' : entry.review ? 'review' : 'plan'
    const title = entry.spec?.description ?? entry.plan?.summary ??
      'Review ' + entry.review?.spec_ids.map(id => byId.get(id)?.spec?.description ?? id).join(', ')
    const failed = entry.error || entry.stopped || entry.stop_reason !== undefined && entry.stop_reason !== 'completed' ||
      entry.report?.outcome === 'failed' || entry.findings?.some(finding => finding.severity === 'must_fix')
    const state = pending.has(id) || entry.plan && !entry.plan.decision ? 'waiting'
      : failed ? 'failed' : entry.plan || entry.report || entry.findings !== undefined ? 'completed'
        : running ? 'running' : queued ? 'idle' : 'failed'
    const row: RoadmapWork = { session, id, title, kind, state, date: entry.created_at }
    return [{ row, phases: phaseLinks(entry) }]
  })
}

export function registerReads(ctx: Context): void {
  for (const name of ['read_spec', 'read_report'] as const) ctx.tools.register(defineTool({
    name, description: `Read full saved ${name === 'read_spec' ? 'work, draft or shared plan' : 'report, answer, findings or plan'} by S/Q/R/P id, including P1.2. Reads only this Leader's work store. Implementers and Explorers can read only their own ids.`,
    parameters: { id: { type: 'string', required: true } }, isConcurrencySafe: () => true,
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, exec) {
      if (!exec.agent) throw new Error('Read tools require a work agent.')
      const root = ctx.symphonaiBoard.root(exec.agent)
      const snapshot = await ctx.symphonaiBoard.store.read(root.id)
      const draftMatch = /^(P[1-9]\d{0,8})\.([1-9]\d{0,2})$/.exec(args.id)
      const owner = workAgents(snapshot).find(agent => agent.entries.some(entry => (entry.spec_id ?? entry.question_id ?? entry.review_id ?? entry.plan_id) === (draftMatch?.[1] ?? args.id) || (!draftMatch && entry.id === args.id)))
      const entry = owner?.entries.find(entry => (entry.spec_id ?? entry.question_id ?? entry.review_id ?? entry.plan_id) === (draftMatch?.[1] ?? args.id) || (!draftMatch && entry.id === args.id))
      if (!entry) throw new Error('Unknown work id.')
      const measured = async (text: string, agentId = owner!.id, entryId = entry.id) => {
        try { await recordDelivery(ctx.symphonaiBoard.store, root.id, agentId, entryId, 'read', text) } catch { /* Reading must succeed even when measurement cannot be saved. */ }
        return text
      }
      const preset = ctx.agentPresets.composedPreset(exec.agent.ctx)
      const restricted = preset === 'implementer' || preset === 'explorer'
      if (draftMatch) {
        const draft = entry.plan?.drafts[Number(draftMatch[2]) - 1]
        if (!draft) throw new Error('Unknown draft id.')
        const sentOwner = draft.sent_as ? snapshot.agents.find(agent => agent.entries.some(entry => entry.spec_id === draft.sent_as)) : undefined
        if (restricted && sentOwner?.id !== exec.agent.id) throw new Error('You can read only your own conversation’s work ids.')
        const sent = sentOwner?.entries.find(entry => entry.spec_id === draft.sent_as)
        if (name === 'read_report') return sent ? measured(fullReport(sent), sentOwner!.id, sent.id) : measured('Draft has not been sent; no report yet.')
        return measured(`${entry.plan?.shared ? `## Shared (${entry.plan_id})\n${entry.plan.shared}\n\n` : ''}${prompt(draft, args.id).replace(/^Spec /, 'Draft ')}\nAfter: ${draft.after?.join(', ') || 'none'}${draft.cwd ? `\nDirectory: ${draft.cwd}` : ''}${draft.agent_id ? `\nAgent: ${draft.agent_id}` : ''}`)
      }
      if (restricted && owner?.id !== exec.agent.id) throw new Error('You can read only your own conversation’s work ids.')
      return measured(name === 'read_spec' ? fullSpec(entry, snapshot.agents) + (entry.notes?.length ? `\n\n## Notes\n${entry.notes.map(note => `${note.id}: ${note.text}${note.error ? ` (${note.error})` : ''}`).join('\n\n')}` : '') : fullReport(entry))
    },
  }))
}
