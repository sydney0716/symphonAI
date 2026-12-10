import { useEffect, useState } from 'react'
import { IconLoadingOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ScopeStandardProps } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { Entry, PendingDecision, WorkResponse } from '../work.js'
import { workAgentLabel, workCard, workCardLabel } from '../work-card.js'
import { agentName, agentStateLabel, workStateColor } from './presentation.js'
import type { Actions } from './index.js'

type State = keyof typeof agentStateLabel
type Member = {
  id: SessionId
  name: string
  state: State
  label: string
  entry?: Entry
  work?: ReturnType<typeof workCard>['work']
  since?: number
  queued?: number
}

export function useTeam(props: ScopeStandardProps<'session'>, root: SessionId, snapshot?: WorkResponse) {
  const projections = props.useSessions(state => state.projectionsBySession)
  const statuses = props.useSessionStatus(value => value)
  const catalog = (projections[root]?.values.subagentCatalog ?? []).filter(agent => agent.mode === 'continuable' && workAgentLabel(agent.label))
  const saved = snapshot?.agents ?? []
  const ids = [...new Set([...catalog].sort((a, b) => a.createdAt - b.createdAt).map(agent => agent.id)
    .concat(saved.filter(agent => agent.id !== root).map(agent => agent.id as SessionId)))]
  const agents: Member[] = ids.map((id, index) => {
    const agent = saved.find(agent => agent.id === id)
    const child = catalog.find(agent => agent.id === id)
    const entry = agent?.entries.at(-1)
    const status = statuses.get(id)
    const name = agent ? agentName(agent, index) : child?.label?.split(/\s+\u00b7\s+/u)[0] ?? `Agent ${index + 1}`
    const card = workCard(entry, Boolean(status?.running), Boolean(status?.pendingInteraction))
    const values = projections[id]?.values as { subagentTiming?: { active?: { since: number } } } | undefined
    return { id, name, entry, ...card,
      since: card.state === 'running' ? values?.subagentTiming?.active?.since ?? entry?.created_at : undefined }
  })
  const running = new Set(agents.filter(agent => statuses.get(agent.id)?.running).map(agent => String(agent.id)))
  const leaderRunning = statuses.get(root)?.running
  if (leaderRunning) running.add(root)
  const decision = snapshot?.pending?.[0]
  const waiting = decision !== undefined || Boolean(statuses.get(root)?.pendingInteraction)
  const queued = snapshot?.queue?.filter(item => item.state === 'queued' || item.state === 'held').length ?? 0
  const plan = (projections[root]?.values as { plan?: { active: boolean; pending: boolean } } | undefined)?.plan
  const following = agents.filter(agent => agent.state === 'running').length
  const activity = plan?.active || plan?.pending
  const label = waiting ? 'Question' : activity ? 'Planning' : following ? `Following ${following} ${following === 1 ? 'agent' : 'agents'}` : leaderRunning ? 'Working' : 'Idle'
  const leader: Member = { id: root, name: 'Leader', state: waiting ? 'waiting' : leaderRunning ? 'running' : 'idle',
    label, queued }
  return { members: [leader, ...agents], running, decision, childRunning: catalog.some(agent => statuses.get(agent.id)?.running === true) }
}

export function TeamIcon({ state }: { state: State }) {
  if (state !== 'running') return null
  return <span className="symphonai-team-icon symphonai-status-spinner" aria-hidden="true">
    <IconLoadingOutlineRegular size={16}/>
  </span>
}

export function Team({ members, decision, root, openAgent, openWork }: {
  members: Member[]; decision?: PendingDecision; root: SessionId
  openAgent: Actions['openAgent']; openWork(id: string): void
}) {
  const [now, setNow] = useState(Date.now)
  const ticking = members.some(member => member.state === 'running' && member.since !== undefined)
  useEffect(() => {
    if (!ticking) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [ticking])
  return <>
    <h2>Team</h2>
    <div className="symphonai-team">
      {members.map(member => {
        const leader = member.id === root
        const work = member.work
        const state = agentStateLabel[member.state]
        const tooltip = [member.name, state, member.label !== workCardLabel[member.state] && member.label, leader && decision?.question].filter(Boolean).join('\n')
        const elapsed = member.since === undefined ? undefined : Math.max(0, Math.floor((now - member.since) / 1000))
        const workLabel = work && `${work.id} ${work.title} (${state})`
        const findings = member.entry?.findings
        const reviewLabel = findings === undefined ? work?.title : findings.length
          ? `${findings.length} ${findings.length === 1 ? 'finding' : 'findings'}, ${findings.filter(item => item.severity === 'must_fix').length} must-fix`
          : 'No findings'
        return <div key={member.id} className="symphonai-team-card">
          <div className="symphonai-team-line">
            <button type="button" className="symphonai-team-member" title={tooltip} aria-label={`${member.name} (${state})`}
              onClick={() => openAgent(root, member.id)}>{member.name}</button>
            <TeamIcon state={member.state}/>
            {elapsed !== undefined && <span>{Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2,'0')}</span>}
            {!!member.queued && <span>{member.queued} queued</span>}
          </div>
          {work && member.entry?.review ? <span className="symphonai-team-work" style={{ color: workStateColor(state), cursor: 'default' }}
            title={`${work.id} ${reviewLabel} (${state})`}>
            <strong>{work.id}</strong><span className="symphonai-team-label">{reviewLabel}</span>
          </span> : work && workLabel ? <button type="button" className="symphonai-team-work" style={{ color: workStateColor(state) }}
            title={workLabel} aria-label={workLabel} onClick={() => openWork(work.id)}>
            <strong>{work.id}</strong><span className="symphonai-team-label">{work.title}</span>
          </button> : null}
        </div>
      })}
    </div>
  </>
}
