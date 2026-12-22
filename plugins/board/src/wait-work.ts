import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { workMessageSender, workNotice } from './messages.js'
import { entryId, entryStatus } from './work-card.js'
import { phaseRunFor, reportChecksRunning, type Entry } from './work.js'
import type {} from './index.js'

const finished = (entry: Entry) => Boolean(entry.report || entry.error || entry.stopped || entry.stop_reason)
const human = (kind: string) => kind === 'user' || kind === 'user-question-reply'

export interface WorkOutcomes {
  isSaving(root: string): boolean
  unreported(root: string): Set<string> | undefined
}

const entryRow = (entry: Entry) => {
  const id = entryId(entry)
  if (entry.report?.summary.startsWith('Decision needed:')) return `${id} needs a decision.`
  const status = entryStatus(entry, false)
  const reason = status === 'failed'
    ? entry.error?.trim() || (entry.report?.outcome === 'failed' ? entry.report.summary.trim() : entry.stop_reason && entry.stop_reason !== 'completed' ? entry.stop_reason : undefined)
    : undefined
  return reason ? `${id} failed: ${reason}` : `${id} ${status}.`
}

export function registerWaitWork(ctx: Context, outcomes?: WorkOutcomes) {
  const lifetime = new AbortController()
  ctx.effect(() => () => lifetime.abort())
  ctx.tools.register(defineTool({
    name: 'wait_work',
    description: 'Wait for active work or a message that needs attention.',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute(_args, exec) {
      const leader = exec.agent
      if (!leader || ctx.agentPresets.composedPreset(leader.ctx) !== 'leader') throw new Error('Only the Leader waits for work.')
      const root = leader.id
      const board = ctx.symphonaiBoard
      const signal = AbortSignal.any([lifetime.signal, board.stops.signal(root, exec.signal)])
      const rows = new Map<string, string>()
      const result = (reason: string) => [reason, ...rows.values()].join('\n')
      let initial: Set<string> | undefined
      let initialChecks: Map<string, string> | undefined
      const observed = new Set<string>()
      let resume = () => {}
      let revision = 0
      let disposed = false
      const wake = () => { revision++; resume() }
      const ownerChanged = (id: string) => { if (id === root) wake() }
      const childChanged = ({ agent }: { agent: Agent }) => {
        if (agent.session.header.parentSession === root) wake()
      }
      const off = [
        ctx.on('symphonai/board-changed', ownerChanged, { global: true }),
        ctx.on('symphonai/work-settled', ownerChanged, { global: true }),
        ctx.on('agent/status', childChanged, { global: true }),
        ctx.on('agent/disposed', event => {
          if (event.agent === leader) { disposed = true; wake() }
          else childChanged(event)
        }, { global: true }),
        ctx.on('agent/inbox/inserted', ({ agent }) => { if (agent === leader) wake() }, { global: true }),
      ]
      signal.addEventListener('abort', wake, { once: true })
      try {
        while (!disposed && !signal.aborted) {
          const changed = new Promise<void>(resolve => { resume = resolve })
          const before = revision
          const snapshot = await board.store.read(root)
          if (disposed || signal.aborted) break
          if (snapshot.error) throw new Error(snapshot.error)
          const work = snapshot.agents.flatMap(owner => owner.entries.filter(entry => entry.spec_id))
          const running = ctx.agents.list().filter(agent => agent.status === 'running' && agent.session.header.parentSession === root)
          const checking = new Set<string>()
          for (const agent of running) {
            const entry = snapshot.agents.find(owner => owner.id === agent.id)?.entries.at(-1)
            if (!entry) continue
            observed.add(entry.id)
            if (reportChecksRunning(entry, true)) checking.add(entry.id)
          }
          const inbox = [...leader.inbox.nextStep, ...leader.inbox.nextTurn]
          const reported = new Set(inbox.flatMap(message => {
            const notice = workNotice(leader, message)
            return notice ? [notice.entry] : []
          }))
          const pendingIds = outcomes?.unreported(root)
          const setRow = (entry: Entry) => {
            rows.set(entry.id, entryRow(entry))
          }
          const deliver = (reason: string) => {
            for (const id of rows.keys()) pendingIds?.delete(id)
            return result(reason)
          }
          initial ??= new Set(work.filter(entry => finished(entry) && !checking.has(entry.id) && !pendingIds?.has(entry.id)).map(entry => entry.id))
          initialChecks ??= new Map((snapshot.phaseRuns ?? []).filter(run => run.final_checks !== undefined)
            .map(run => [run.id, JSON.stringify(run.final_checks)]))
          let needsAttention = false
          for (const entry of work) {
            if (checking.has(entry.id) || !finished(entry) || (initial.has(entry.id) && !reported.has(entry.id))) continue
            const decision = entry.report?.summary.startsWith('Decision needed:')
            const status = entryStatus(entry, false)
            if (decision || status === 'failed') needsAttention = true
            setRow(entry)
          }
          for (const run of snapshot.phaseRuns ?? []) {
            if (run.state === 'checking') {
              initialChecks.delete(run.id)
              continue
            }
            if (run.final_checks === undefined || initialChecks.get(run.id) === JSON.stringify(run.final_checks)) continue
            const checks = new Map<string, boolean>()
            for (const check of run.final_checks) checks.set(check.spec_id, check.passed && checks.get(check.spec_id) !== false)
            for (const [id, passed] of checks) rows.set(`${run.id}:${id}`, `${id} final checks ${passed ? 'passed' : 'failed'}.`)
          }
          if (leader.inbox.nextStep.some(message => human(message.source.kind))) {
            return deliver('The person sent a message.')
          }
          if (leader.inbox.nextTurn.some(message => human(message.source.kind))) {
            return deliver('The person queued a message. End this turn so theirs can start.')
          }
          const senders = new Set(inbox.flatMap(message => {
            const id = workMessageSender(message)
            return id && !workNotice(leader, message) ? [id] : []
          }))
          if (senders.size) {
            const lines = [...senders].map(id => {
              const entry = snapshot.agents.find(owner => owner.id === id)?.entries.at(-1)
              return `Message from ${entry ? entryId(entry) : id}.`
            })
            return deliver(lines.join('\n'))
          }
          if (needsAttention) return deliver('Work needs attention.')
          const queued = snapshot.queue?.filter(item => item.state === 'queued') ?? []
          const blocked = queued.find(item => phaseRunFor(snapshot, item.entry)?.state === 'needs_attention' && !item.entry.resolving)
          if (blocked) return deliver(`${blocked.work_id} is waiting for its phase to be resolved.`)
          // Check again after an event that arrived during the snapshot read.
          if (revision !== before) continue
          if (!running.length && !queued.length && !outcomes?.isSaving(root) && !board.queue.isPending(root) &&
            !board.phaseRuns.isPending(root) && !snapshot.phaseRuns?.some(run => run.state === 'checking')) {
            for (const entry of work) {
              if ((observed.has(entry.id) || pendingIds?.has(entry.id)) && !rows.has(entry.id)) setRow(entry)
            }
            return deliver(rows.size ? 'All work finished.' : 'No work is running or queued.')
          }
          await changed
        }
        exec.signal.throwIfAborted()
        lifetime.signal.throwIfAborted()
        return result('Work stopped.')
      } finally {
        signal.removeEventListener('abort', wake)
        for (const dispose of off) dispose()
      }
    },
  }))
}
