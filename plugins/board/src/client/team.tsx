import { useEffect, useState } from 'react'
import { IconLoadingOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ScopeStandardProps } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { PendingDecision, WorkResponse } from '../work.js'
import { visibleSlots, workCard, workCardLabel, workRoster } from '../work-card.js'
import { agentName, agentStateLabel } from './presentation.js'
import { elapsedTime } from '../mobile/protocol.js'
import type { Actions } from './index.js'

type State = keyof typeof agentStateLabel
type Member = {
  id: SessionId
  name: string
  state: State
  label: string
  work?: ReturnType<typeof workCard>['work']
  since?: number
  queued?: number
}

export function useTeam(props: ScopeStandardProps<'session'>, root: SessionId, snapshot?: WorkResponse) {
  const projections = props.useSessions(state => state.projectionsBySession)
  const statuses = props.useSessionStatus(value => value)
  const catalog = projections[root]?.values.subagentCatalog ?? []
  const roster = workRoster(root, snapshot?.agents ?? [], catalog)
  const agents = roster.map(agent => {
    const id = agent.id as SessionId
    const status = statuses.get(id)
    const working = Boolean(status?.running || status?.pendingInteraction)
    const card = workCard(agent.entry, Boolean(status?.running), Boolean(status?.pendingInteraction))
    const since = projections[id]?.values.subagentTiming?.active?.since ?? agent.entry?.created_at ?? agent.createdAt
    return { ...agent, ...card, id, name: agentName(agent), working, state: working ? card.state : 'idle' as const,
      work: working ? card.work : undefined, since: working ? since : undefined }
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
  return { members: [leader, ...visibleSlots(agents, snapshot?.limits)], running, decision, childRunning: running.size > Number(Boolean(leaderRunning)) }
}

export function TeamIcon({ state }: { state: State }) {
  if (state !== 'running') return null
  return <span className="symphonai-team-icon symphonai-status-spinner" aria-hidden="true">
    <IconLoadingOutlineRegular size={16}/>
  </span>
}

export function useTeamClock(members: Member[]) {
  const [now, setNow] = useState(Date.now)
  const ticking = members.some(member => member.since !== undefined)
  useEffect(() => {
    if (!ticking) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [ticking])
  return now
}

export function Team({ members, decision, root, openLeader, openWork }: {
  members: Member[]; decision?: PendingDecision; root: SessionId
  openLeader: Actions['openLeader']; openWork(id: string): void
}) {
  const now = useTeamClock(members)
  return <>
    <h2>Team</h2>
    <div className="symphonai-team">
      {members.map(member => {
        const leader = member.id === root
        const work = member.work
        const state = agentStateLabel[member.state]
        const tooltip = [member.name, state, member.label !== workCardLabel[member.state] && member.label, decision?.question].filter(Boolean).join('\n')
        return <div key={member.id} className="symphonai-team-card">
          {leader ? <div className="symphonai-team-line">
            <button type="button" className="symphonai-team-member" title={tooltip} aria-label={`${member.name} (${state})`}
              onClick={() => openLeader(root)}>{member.name}</button>
            <TeamIcon state={member.state}/>
            {!!member.queued && <span>{member.queued} queued</span>}
          </div> : work ? <button type="button" className="symphonai-team-line symphonai-team-work"
            title={`${work.id} ${work.title} (${state})`} onClick={() => openWork(work.id)}>
            <span>{member.name}</span><strong>{work.id}</strong><span className="symphonai-team-label">{work.title}</span>
            <TeamIcon state={member.state}/>
            {member.since !== undefined && <span>{elapsedTime(member.since, now)}</span>}
          </button> : <div className="symphonai-team-line">{member.name}</div>}
        </div>
      })}
    </div>
  </>
}
