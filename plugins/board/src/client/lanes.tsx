import { entryId, entryTitle } from '../work-card.js'
import { costLabel, useUsage } from './usage.js'
import type { UsageResponse } from '../usage.js'
import type { RoadmapView, RoadmapWorkView } from '../roadmap.js'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { reportChecksRunning, type WorkResponse, type Entry, type PhaseRun, type QueueItem } from '../work.js'
import { agentName, roadmapWorkState } from './presentation.js'
import { DecisionButtons } from './decision-buttons.js'
import { CardDetail } from './detail.js'
import { useWork } from './use-work.js'

export type Card = {
  id: string
  title: string
  state: string
  status: string
  lane: 'Question' | 'Problem' | 'Running' | 'Queued' | 'Done'
  owner?: string
  entry?: Entry
  phaseRun?: PhaseRun
  queue?: QueueItem
  overview?: 'Planned' | 'Running' | 'Done'
}

function phaseLabel(roadmap: RoadmapView | undefined, link: Entry['phase']) {
  if (!link) return undefined
  const phase = roadmap?.phases.find(phase => phase.key === link.key)
  return phase ? `Phase ${phase.position}` : link.title
}

function cardsFor(snapshot: WorkResponse | undefined, session: SessionId, running: Set<string>, roadmap?: RoadmapView, usage?: UsageResponse): Card[] {
  if (!snapshot) return []
  const cards: Card[] = []
  const questions = new Set(snapshot.pending?.map(item => item.item))
  const entries = snapshot.agents.flatMap(agent => agent.entries)
  for (const [index, agent] of snapshot.agents.entries()) {
    for (const entry of agent.entries) {
      const live = running.has(agent.id) && agent.entries.at(-1) === entry && !entry.error && !entry.stopped && !entry.stop_reason
      const checking = reportChecksRunning(entry, live)
      const pending = !checking && (questions.has(entryId(entry)) || (entry.plan && !entry.plan.decision))
      const active = checking || (live && !entry.plan && !entry.report && !entry.findings && !entry.unformatted)
      const phaseRun = snapshot.phaseRuns?.find(phaseRun => phaseRun.plan_id === entry.plan_id)
      const checks = entry.report?.checks ?? entry.check_results ?? []
      const passed = checks.filter(check => 'passed' in check && check.passed).length
      let status = 'Running'
      if (entry.stopped || entry.stop_reason === 'aborted') status = 'Stopped'
      else if (entry.error) status = 'Problem'
      else if (pending) status = 'Question'
      else if (entry.planning)
        status = phaseRun
          ? 'Started'
          : entry.plan?.decision?.state === 'revise'
            ? 'Keep planning'
            : entry.plan?.decision?.state === 'approved'
              ? 'Approved'
              : active
                ? 'Planning'
                : entry.plan?.decision?.state === 'cancelled'
                  ? 'Cancelled'
                  : 'No plan submitted'
      else if (entry.report && !checking)
        status = checks.length ? `${passed === checks.length ? '✓' : '✗'} ${passed}/${checks.length} checks` : 'No checks'
      else if (entry.findings) status = entry.findings.length ? `${entry.findings.length} ${entry.findings.length === 1 ? 'finding' : 'findings'}, ${entry.findings.filter(item => item.severity === 'must_fix').length} must-fix` : 'No findings'
      else if (!active) status = 'No result'
      cards.push({
        id: entryId(entry), title: entryTitle(entry), entry, owner: agent.id,
        lane: pending ? 'Question' : active ? 'Running' : 'Done',
        overview: pending || active || entry.stopped || entry.error || entry.report?.outcome !== 'completed' ? 'Running' : 'Done',
        state: status,
        status: [status, agent.role === 'leader' ? 'Leader' : agentName(agent, index), agent.model?.name, phaseLabel(roadmap, entry.phase), usage?.items[entryId(entry)] && costLabel(usage.items[entryId(entry)])].filter(Boolean).join('\n'),
      })
    }
  }
  for (const phaseRun of snapshot.phaseRuns ?? []) {
    const plan = entries.find(entry => entry.plan_id === phaseRun.plan_id)
    const state = phaseRun.state === 'kept' ? 'Done'
      : phaseRun.state === 'discarded' || phaseRun.state === 'cancelled' ? 'Planned' : 'Running'
    const phase = roadmap?.phases.find(phase => phase.key === phaseRun.phase?.key && phase.phaseRun?.id === phaseRun.id &&
      phase.runs?.at(-1)?.session === session)
    const title = phase ? `Phase ${phase.position} ${phase.title}` : plan?.plan?.summary ?? phaseRun.branch
    cards.push({ id: phaseRun.id, title, phaseRun,
      state, status: state, overview: state, lane: state === 'Planned' ? 'Queued' : state })
  }
  const waiting = (snapshot.queue ?? []).filter(item => item.state === 'queued').sort((a,b) => a.queued_at - b.queued_at)
  for (const queue of snapshot.queue ?? []) {
    if (queue.state === 'delivered' || queue.state === 'removed') continue
    const owner = snapshot.agents.find(agent => agent.id === queue.target_agent)
    const state = queue.state === 'blocked' ? 'Blocked: ' + queue.reason : queue.state === 'held' ? 'Held' : `${waiting.indexOf(queue)+1} in queue`
    cards.push({ id: queue.work_id, title: entryTitle(queue.entry), queue, entry: queue.entry, owner: queue.target_agent, lane: 'Queued',
      state: queue.state === 'blocked' ? 'Blocked' : state,
      status: [state, owner && agentName(owner, snapshot.agents.indexOf(owner)), owner?.model?.name, phaseLabel(roadmap, queue.entry.phase)].filter(Boolean).join('\n') })
  }
  return cards
}

export const teamWorkHash = '#symphonai-agents/'

export function useWorkDetails({ snapshot, running, session, conversation, openConversation, usage, view, panel, backToAgents }: {
  snapshot?: WorkResponse; usage?: UsageResponse; running: Set<string>; session: SessionId; conversation(id: string): void
  openConversation(id: string): void; view?: RoadmapWorkView; panel: RefObject<HTMLElement | null>; backToAgents(): void
}) {
  const [stack, setStack] = useState<{ id: string; session: SessionId; scroll: number; fromTeam: boolean }[]>([])
  const restore = useRef(0)
  const selection = stack.at(-1)
  const owner = selection?.session ?? session
  const remote = owner !== session
  const { snapshot: remoteSnapshot } = useWork(owner, remote)
  const remoteUsage = useUsage(owner, remoteSnapshot)
  const activeSnapshot = remote ? remoteSnapshot : snapshot
  const activeUsage = remote ? remoteUsage : usage
  const cards = cardsFor(activeSnapshot, owner, remote ? new Set() : running, view, activeUsage)
  const selected = cards.find(card => card.id === selection?.id)
  const open = (id: string, sessionId = session, fromTeam = false) => {
    const scroll = panel.current?.scrollTop ?? 0
    restore.current = 0
    setStack(previous => {
      const next = { id, session: sessionId, scroll, fromTeam }
      return fromTeam || previous.at(-1)?.fromTeam ? [next] : [...previous, next]
    })
  }
  const back = () => {
    restore.current = selection?.scroll ?? 0
    setStack(previous => previous.slice(0,-1))
    if (selection?.fromTeam) backToAgents()
  }
  useEffect(() => {
    const fromHash = () => {
      const hash = window.location.hash
      if (hash.startsWith('#symphonai-')) {
        const fromTeam = hash.startsWith(teamWorkHash)
        history.replaceState(history.state, '', location.pathname + location.search)
        const id = hash.slice(fromTeam ? teamWorkHash.length : '#symphonai-'.length)
        open(id, session, fromTeam)
      }
    }
    fromHash()
    window.addEventListener('hashchange', fromHash)
    return () => window.removeEventListener('hashchange', fromHash)
  }, [session])
  useLayoutEffect(() => {
    const element = panel.current
    if (element) element.scrollTop = restore.current
  }, [stack])
  const phase = selected?.entry?.phase
  const phaseRunRows = selected?.phaseRun?.phase && view?.work[selected.phaseRun.phase.key]
  const detail = selected && <CardDetail card={selected} phaseRunUsage={selected.phaseRun && activeUsage?.phaseRuns[selected.id]}
    overviewFor={id => {
      const row = phaseRunRows?.find(row => row.id === id && row.session === owner)
      return row ? roadmapWorkState[row.state] : cards.find(card => card.id === id)?.overview
    }} cards={cards} session={owner} open={id => open(id, owner)} back={back}
    conversation={remote ? openConversation : conversation} actions={<>
      {phase && <p>From {phaseLabel(view, phase)}{view?.phases.some(item => item.key === phase.key) && phase.title && ': ' + phase.title}</p>}
      <DecisionButtons key={selected.id} card={selected} session={owner}
        pending={selected.phaseRun ? undefined : activeSnapshot?.pending?.find(item => item.item === selected.id)} stopped={activeSnapshot?.stop?.active}/>
    </>}/>
  return { open, detail }
}
