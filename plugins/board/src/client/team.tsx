import { useEffect, useState } from 'react'
import {
  IconCheckCircleFillRegular, IconCloseCircleFillRegular, IconLoadingOutlineRegular, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { ScopeStandardProps } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { Entry, PendingDecision, WorkResponse } from '../work.js'
import { entryId, entryTitle } from './lanes.js'
import { agentName, entryStatus, workStateColor } from './presentation.js'
import type { Actions } from './index.js'

type State = 'idle' | 'running' | 'waiting' | 'completed' | 'failed'
type Member = {
  id: SessionId
  name: string
  state: State
  label: string
  entry?: Entry
  since?: number
  queued?: number
}

function resultLabel(entry: Entry, status: 'completed' | 'failed') {
  const checks = entry.check_results ?? (entry.report && 'checks' in entry.report ? entry.report.checks : undefined)
  const failed = checks?.filter(check => !check.passed).length
  if (failed) return `${failed} of ${checks!.length} checks failed`
  return status === 'failed' ? 'Problem' : 'Finished'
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
    const name = agent ? agentName(agent, index) : child?.label.split(/\s+\u00b7\s+/u)[0] ?? `Agent ${index + 1}`
    if (status?.running) {
      const values = projections[id]?.values as { subagentTiming?: { active?: { since: number } } } | undefined
      return { id, name, entry, state: 'running', label: 'Running', since: values?.subagentTiming?.active?.since ?? entry?.created_at }
    }
    const result = entryStatus(entry, false)
    if (entry && (result === 'completed' || result === 'failed')) return { id, name, entry, state: result, label: resultLabel(entry, result) }
    return { id, name, entry, state: 'idle', label: 'Idle' }
  })
  const running = new Set(agents.filter(agent => agent.state === 'running').map(agent => String(agent.id)))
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

export function TeamIcon({ state, result = false }: { state: State; result?: boolean }) {
  const Icon = state === 'running' ? IconLoadingOutlineRegular
    : result && state === 'completed' ? IconCheckCircleFillRegular
    : result && state === 'failed' ? IconCloseCircleFillRegular : undefined
  if (!Icon) return null
  return <span className={state === 'running' ? 'symphonai-team-icon symphonai-status-spinner' : 'symphonai-team-icon'} data-state={state} aria-hidden="true">
    <Icon size={16}/>
  </span>
}

export function Team({ members, decision, root, openAgent, openWork }: {
  members: Member[]; decision?: PendingDecision; root: SessionId; stopped?: boolean
  openAgent: Actions['openAgent']; openWork(id: string): void
}) {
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
        const title = work ? `${entryId(work)} ${entryTitle(work)}` : member.name
        const tooltip = [title, leader && decision?.question].filter(Boolean).join('\n')
        const state = member.state === 'failed' ? 'Problem' : member.label
        const elapsed = member.since === undefined ? undefined : Math.max(0, Math.floor((now - member.since) / 1000))
        return <div key={member.id} className="symphonai-team-card">
          {leader ? <span className="symphonai-team-member" title={tooltip}>{member.name}</span>
            : <button type="button" className="symphonai-team-member" title={member.name}
              onClick={() => openAgent({ parentSessionId: root, childSessionId: member.id, mode: 'continuable' })}>{member.name}</button>}
          {work ? <button type="button" className="symphonai-team-work" title={tooltip} onClick={() => openWork(entryId(work))}>
            <strong>{entryId(work)}</strong><span className="symphonai-team-label">{entryTitle(work)}</span>
          </button> : <span/>}
          <Tooltip label={tooltip}><span className="symphonai-team-result" style={{ color: workStateColor(state) }}
            title={member.label}>{state}<TeamIcon state={member.state} result/>
            {elapsed !== undefined && <span>{Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2,'0')}</span>}
          </span></Tooltip>
          {!!member.queued && <span>{member.queued} queued</span>}
        </div>
      })}
    </div>
  </>
}
