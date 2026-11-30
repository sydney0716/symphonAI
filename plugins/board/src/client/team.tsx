import { useEffect, useState } from 'react'
import {
  IconCheckCircleFillRegular, IconChecklistOutlineRegular, IconCloseCircleFillRegular, IconCodeOutlineRegular,
  IconLoadingOutlineRegular, IconSearchOutlineRegular, IconSparkleRegular, Modal, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { ScopeStandardProps } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { Entry, PendingDecision, WorkResponse } from '../work.js'
import { cardsFor, entryId, entryTitle, type Card } from './lanes.js'
import { DecisionButtons } from './decision-buttons.js'
import { agentName, entryStatus } from './presentation.js'
import type { Actions } from './index.js'

const roleIcons = {
  leader: IconSparkleRegular,
  implementer: IconCodeOutlineRegular,
  reviewer: IconChecklistOutlineRegular,
  explorer: IconSearchOutlineRegular,
}
type Role = keyof typeof roleIcons
type State = 'idle' | 'running' | 'waiting' | 'completed' | 'failed'
type Member = {
  id: SessionId
  role: Role
  name: string
  state: State
  label: string
  entry?: Entry
  since?: number
}
type Decision = { card: Card; title: string; pending?: PendingDecision }

function resultLabel(entry: Entry, status: 'completed' | 'failed') {
  const checks = entry.check_results ?? (entry.report && 'checks' in entry.report ? entry.report.checks : undefined)
  const failed = checks?.filter(check => !check.passed).length
  if (failed) return `${failed} of ${checks!.length} checks failed`
  return status === 'failed' ? 'Failed' : 'Finished'
}

export function useTeam(props: ScopeStandardProps<'session'>, root: SessionId, snapshot?: WorkResponse) {
  const projections = props.useSessions(state => state.projectionsBySession)
  const statuses = props.useSessionStatus(value => value)
  const catalog = (projections[root]?.values.subagentCatalog ?? []).filter(agent => agent.mode === 'continuable')
  const saved = snapshot?.agents.filter(agent => agent.id !== root && agent.role !== 'planner') ?? []
  const ids = [...new Set([...catalog].sort((a, b) => a.createdAt - b.createdAt).map(agent => agent.id)
    .concat(saved.map(agent => agent.id as SessionId)))]
  const agents: Member[] = ids.map((id, index) => {
    const agent = saved.find(agent => agent.id === id)
    const child = catalog.find(agent => agent.id === id)
    const entry = agent?.entries.at(-1)
    const status = statuses.get(id)
    const role = agent?.role === 'reviewer' || agent?.role === 'explorer' ? agent.role
      : /^reviewer\b/i.test(child?.label ?? '') ? 'reviewer'
      : /^explorer\b/i.test(child?.label ?? '') ? 'explorer' : 'implementer'
    const name = agent ? agentName({ ...agent, model: undefined }, index) : child?.label.split(' · ')[0] ?? `Agent ${index + 1}`
    if (status?.pendingInteraction) return { id, role, name, entry, state: 'waiting', label: 'Waiting for you' }
    if (status?.running) {
      const values = projections[id]?.values as { subagentTiming?: { active?: { since: number } } } | undefined
      return { id, role, name, entry, state: 'running', label: 'Running', since: values?.subagentTiming?.active?.since ?? entry?.created_at }
    }
    const result = entryStatus(entry, false)
    if (entry && (result === 'completed' || result === 'failed')) return { id, role, name, entry, state: result, label: resultLabel(entry, result) }
    return { id, role, name, entry, state: 'idle', label: 'Idle' }
  })
  const running = new Set(agents.filter(agent => agent.state === 'running').map(agent => String(agent.id)))
  const leaderRunning = statuses.get(root)?.running
  if (leaderRunning) running.add(root)
  const cards = cardsFor(snapshot, running)
  const pending = snapshot?.pending?.find(item => cards.some(card => card.id === item.item && (card.loop || card.entry?.plan)))
  const card = pending ? cards.find(card => card.id === pending.item)
    : cards.find(card => card.loop?.state === 'kept' && !card.loop.merged && !card.loop.left)
  const decision = card ? { card, pending, title: pending?.question ?? `Merge ${card.title}?` } : undefined
  const queued = snapshot?.queue?.filter(item => item.state === 'queued' || item.state === 'held').length ?? 0
  const plan = (projections[root]?.values as { plan?: { active: boolean; pending: boolean } } | undefined)?.plan
  const following = agents.filter(agent => agent.state === 'running').length
  const activity = plan?.active || plan?.pending
  const label = decision?.title ?? (activity ? 'Planning' : following ? `Following ${following} ${following === 1 ? 'agent' : 'agents'}` : leaderRunning ? 'Working' : 'Idle')
  const leader: Member = { id: root, role: 'leader', name: 'Leader', state: decision || statuses.get(root)?.pendingInteraction ? 'waiting' : leaderRunning ? 'running' : 'idle',
    label: label + (queued ? ` · ${queued} queued` : '') }
  return { members: [leader, ...agents], running, decision, childRunning: catalog.some(agent => statuses.get(agent.id)?.running === true) }
}

export function TeamIcon({ role, state, result = false }: { role: Role; state: State; result?: boolean }) {
  const Icon = state === 'running' ? IconLoadingOutlineRegular
    : result && state === 'completed' ? IconCheckCircleFillRegular
    : result && state === 'failed' ? IconCloseCircleFillRegular : roleIcons[role]
  return <span className={state === 'running' ? 'symphonai-team-icon symphonai-status-spinner' : 'symphonai-team-icon'} data-state={state} aria-hidden="true">
    <Icon size={16}/>
  </span>
}

export function TeamDecision({ decision, session, stopped, close }: { decision: Decision; session: string; stopped?: boolean; close(): void }) {
  return <Modal open title={decision.title} closeLabel="Close decision" onClose={close}>
    {decision.pending && <p>{decision.card.title}</p>}
    <DecisionButtons card={decision.card} pending={decision.pending} session={session} stopped={stopped}/>
  </Modal>
}

export function Team({ members, decision, root, stopped, openAgent, openWork }: {
  members: Member[]; decision?: Decision; root: SessionId; stopped?: boolean
  openAgent: Actions['openAgent']; openWork(id: string): void
}) {
  const [showDecision, setShowDecision] = useState(false)
  const [now, setNow] = useState(Date.now)
  const ticking = members.some(member => member.state === 'running' && member.since !== undefined)
  useEffect(() => {
    if (!ticking) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [ticking])
  return <>
    <h2>Team</h2>
    <div className="symphonai-team">
      {members.map(member => {
        const leader = member.id === root
        const work = member.state !== 'waiting' && member.state !== 'idle' && member.entry
        const title = work ? `${entryId(work)} · ${entryTitle(work)}` : undefined
        const elapsed = member.since === undefined ? undefined : Math.max(0, Math.floor((now - member.since) / 1000))
        return <div key={member.id} className="symphonai-team-card">
          <button type="button" className="symphonai-team-member" disabled={leader && !decision}
            onClick={() => leader ? setShowDecision(true) : openAgent({ parentSessionId: root, childSessionId: member.id, mode: 'continuable' })}>
            <TeamIcon role={member.role} state={member.state === 'waiting' ? 'waiting' : 'idle'}/>
            <span className="symphonai-team-label">{member.name}</span>
            {!work && <span className="symphonai-team-status" data-state={member.state} title={member.label}>{member.label}</span>}
          </button>
          {work && <button type="button" className="symphonai-team-work" onClick={() => openWork(entryId(work))}>
            <span className="symphonai-team-label" title={title}>{title}</span>
            <Tooltip label={member.label}><span aria-label={member.label}><TeamIcon role={member.role} state={member.state} result/></span></Tooltip>
            {elapsed !== undefined && <span>{Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2,'0')}</span>}
          </button>}
        </div>
      })}
    </div>
    {showDecision && decision && <TeamDecision decision={decision} session={root} stopped={stopped} close={() => setShowDecision(false)}/>}
  </>
}
