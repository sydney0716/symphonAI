import { costLabel } from './usage.js'
import type { UsageResponse } from '../usage.js'
import type { RoadmapView } from '../roadmap.js'
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { BoardSnapshot, WorkResponse, Entry, Loop, QueueItem } from '../work.js'
import { agentName } from './presentation.js'
import { DecisionButtons } from './decision-buttons.js'
import { CardDetail } from './detail.js'

export type Card = {
  id: string
  title: string
  state: string
  status: string
  lane: 'Needs you' | 'Running' | 'Queued' | 'Done'
  owner?: string
  entry?: Entry
  loop?: Loop
  queue?: QueueItem
}

export const entryId = (entry: Entry) => entry.spec_id ?? entry.question_id ?? entry.review_id ?? entry.plan_id ?? entry.id
export const entryTitle = (entry: Entry) => entry.plan?.summary ?? entry.planning?.goal ?? entry.spec?.description ?? entry.question?.question ?? (entry.review ? 'Review ' + entry.review.spec_ids.join(', ') : entry.follow_up ?? 'Work')

function phaseLabel(roadmap: RoadmapView | undefined, link: Entry['phase']) {
  if (!link) return undefined
  const phase = roadmap?.phases.find(phase => phase.key === link.key)
  return phase ? `Phase ${phase.position}` : link.title
}

export function cardsFor(snapshot: BoardSnapshot | undefined, running: Set<string>, roadmap?: RoadmapView, usage?: UsageResponse): Card[] {
  if (!snapshot) return []
  const cards: Card[] = []
  const entries = snapshot.agents.flatMap(agent => agent.entries)
  for (const [index, agent] of snapshot.agents.entries()) {
    for (const entry of agent.entries) {
      const live = running.has(agent.id) && agent.entries.at(-1) === entry && !entry.error && !entry.stopped && !entry.stop_reason
      const pending = entry.plan && !entry.plan.decision
      const active = live && !entry.plan && !entry.report && !entry.answer && !entry.findings && !entry.unformatted
      const loop = snapshot.loops?.find(loop => loop.plan_id === entry.plan_id)
      const checks = entry.report && 'checks' in entry.report ? entry.report.checks ?? [] : entry.check_results ?? []
      const passed = checks.filter(check => 'passed' in check && check.passed).length
      let status = 'Running'
      if (entry.stopped || entry.stop_reason === 'aborted') status = 'Stopped'
      else if (entry.error) status = 'Error'
      else if (entry.planning)
        status = pending
          ? 'Waiting for you'
          : loop
            ? 'Started as ' + loop.id
            : entry.plan?.decision?.state === 'revise'
              ? 'Keep planning'
              : entry.plan?.decision?.state === 'approved'
                ? 'Approved'
                : active
                  ? 'Planning'
                  : entry.plan?.decision?.state === 'cancelled'
                    ? 'Cancelled'
                    : 'No plan submitted'
      else if (entry.report)
        status = checks.length ? `${passed === checks.length ? '✓' : '✗'} ${passed}/${checks.length} checks` : 'No checks'
      else if (entry.answer) status = 'Answered'
      else if (entry.findings) status = entry.findings.length ? `${entry.findings.length} ${entry.findings.length === 1 ? 'finding' : 'findings'}, ${entry.findings.filter(item => item.severity === 'must_fix').length} must-fix` : 'No findings'
      else if (!active) status = 'No result'
      cards.push({
        id: entryId(entry), title: entryTitle(entry), entry, owner: agent.id,
        lane: pending ? 'Needs you' : active ? 'Running' : 'Done',
        state: status,
        status: [status, agent.role === 'leader' ? 'Leader' : agentName(agent, index), agent.role === 'leader' ? agent.model?.name : undefined, entry.loop_id, phaseLabel(roadmap, entry.phase), usage?.items[entryId(entry)] && costLabel(usage.items[entryId(entry)])].filter(Boolean).join(' · '),
      })
    }
  }
  for (const loop of snapshot.loops ?? []) {
    const plan = entries.find(entry => entry.plan_id === loop.plan_id)
    const specs = entries.filter(entry => entry.loop_id === loop.id && entry.spec)
    const done = new Set(specs.filter(entry => entry.report?.outcome === 'completed' && entry.integration === 'done').map(entry => entry.draft_id ?? entry.spec_id?.split('F')[0]))
    const needs = loop.question_id || ['awaiting_decision', 'needs_attention'].includes(loop.state) || (loop.state === 'kept' && !loop.merged && !loop.left)
    const states = {
      running: 'Running',
      checking: 'Final checks',
      paused: 'Stopped',
      needs_attention: 'Needs attention',
      awaiting_decision: 'Waiting for you',
      kept: loop.merged
        ? 'Merged into ' + loop.merged.into + (loop.merged.branch_deleted ? ' · branch removed' : '')
        : loop.left
          ? 'Finished on ' + loop.branch
          : 'Finished, not merged',
      discarded: 'Discarded',
      cancelled: 'Cancelled',
    }
    const total = usage?.loops[loop.id]
    cards.push({ id: loop.id, title: plan?.plan?.summary ?? loop.branch, loop,
      state: states[loop.state],
      status: `${loop.branch} · ${done.size} of ${plan?.plan?.drafts.length ?? specs.length} specs done · ${states[loop.state]}${phaseLabel(roadmap, loop.phase) ? ' · ' + phaseLabel(roadmap, loop.phase) : ''}${total ? ' · ' + costLabel(total) : ''}`,
      lane: needs ? 'Needs you' : ['running', 'checking', 'paused'].includes(loop.state) ? 'Running' : 'Done' })
  }
  const waiting = (snapshot.queue ?? []).filter(item => item.state === 'queued').sort((a,b) => a.queued_at - b.queued_at)
  for (const queue of snapshot.queue ?? []) {
    if (queue.state === 'delivered' || queue.state === 'removed') continue
    const owner = snapshot.agents.find(agent => agent.id === queue.target_agent)
    const state = queue.state === 'blocked' ? 'Blocked: ' + queue.reason : queue.state === 'held' ? 'Held' : `${waiting.indexOf(queue)+1} in queue`
    cards.push({ id: queue.work_id, title: entryTitle(queue.entry), queue, entry: queue.entry, owner: queue.target_agent, lane: 'Queued',
      state: queue.state === 'blocked' ? 'Blocked' : state,
      status: [state, owner && agentName(owner, snapshot.agents.indexOf(owner)), queue.entry.loop_id].filter(Boolean).join(' · ') })
  }
  return cards
}

export function useWorkDetails({ snapshot, running, session, conversation, usage, view, panel }: {
  snapshot?: WorkResponse; usage?: UsageResponse; running: Set<string>; session: string; conversation?(id: string): void
  view?: RoadmapView; panel: RefObject<HTMLElement | null>
}) {
  const [stack, setStack] = useState<{ id: string; scroll: number }[]>([])
  const restore = useRef(0)
  const cards = cardsFor(snapshot, running, view, usage)
  const selected = cards.find(card => card.id === stack.at(-1)?.id)
  const open = (id: string) => {
    const scroll = panel.current?.scrollTop ?? 0
    restore.current = 0
    setStack(previous => [...previous, { id, scroll }])
  }
  const back = () => {
    restore.current = stack.at(-1)?.scroll ?? 0
    setStack(previous => previous.slice(0,-1))
  }
  useEffect(() => {
    const fromHash = () => {
      const hash = window.location.hash
      if (hash.startsWith('#symphonai-')) {
        history.replaceState(history.state, '', location.pathname + location.search)
        open(hash.slice('#symphonai-'.length))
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
  const phase = selected?.loop?.phase ?? selected?.entry?.phase
  const detail = selected && <CardDetail card={selected} loopUsage={selected.loop && usage?.loops[selected.id]}
    cards={cards} session={session} open={open} back={back} conversation={conversation} actions={<>
      {phase && <p>From {phaseLabel(view, phase)}{view?.phases.some(item => item.key === phase.key) && phase.title && ' · ' + phase.title}</p>}
      <DecisionButtons key={selected.id} card={selected} session={session} pending={snapshot?.pending?.find(item => item.item === selected.id)} stopped={snapshot?.stop?.active}/>
    </>}/>
  return { open, detail }
}
