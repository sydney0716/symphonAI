import { InlineWarning } from './inline-warning.js'
import { useEffect, useRef, useState } from 'react'
import { Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RoadmapWorkView } from '../roadmap.js'
import type { RoadmapWork } from '../read-work.js'
import type { UsageResponse } from '../usage.js'
import type { WorkResponse } from '../work.js'
import { useWorkDetails } from './lanes.js'
import { TeamIcon } from './team.js'
import { workStateColor } from './presentation.js'

function useRoadmap(sessionId: string) {
  const [view, setView] = useState<RoadmapWorkView>()
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    async function refresh() {
      try {
        const url = new URL('symphonai/roadmap', document.baseURI)
        url.searchParams.set('session', sessionId)
        const response = await fetch(url, { cache: 'no-store', signal: controller.signal })
        const data = await response.json()
        if (!response.ok) throw new Error(data.message ?? 'The roadmap could not be loaded.')
        if (!controller.signal.aborted) {
          setView(data)
          setError('')
        }
      } catch (cause) {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause))
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void refresh(), 2500)
      }
    }
    void refresh()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [sessionId])
  return { view, error }
}

const stateLabel = { waiting: 'Question', running: 'Running', completed: 'Finished', failed: 'Problem', idle: 'Queued' }

export function RoadmapTab({ sessionId, open, snapshot, running, usage, conversation }: {
  sessionId: SessionId; open(id: SessionId): void; snapshot?: WorkResponse; running: Set<string>; usage?: UsageResponse
  conversation(id: string): void
}) {
  const { view, error } = useRoadmap(sessionId)
  const panel = useRef<HTMLElement>(null)
  const details = useWorkDetails({ session: sessionId, snapshot, running, usage, view, panel, conversation })
  const work = (row: RoadmapWork) => {
    const state = stateLabel[row.state]
    return <Tooltip key={row.session + '/' + row.id} label={`${row.title} (${state})`}>
      <button type="button" className="symphonai-roadmap-row" data-kind={row.kind} aria-label={`${row.title} (${state})`}
        onClick={() => row.session === sessionId ? details.open(row.id) : open(row.session as SessionId)}>
        <span className="symphonai-roadmap-icon" aria-hidden="true"><TeamIcon state={row.state} showFinished/></span>
        <span className="symphonai-roadmap-title">{row.title}</span>
        {(row.state === 'waiting' || row.state === 'failed') && <span className="symphonai-team-status"
          style={{ color: workStateColor(state) }}>{state}</span>}
      </button>
    </Tooltip>
  }
  return <section className="symphonai-agents-panel" aria-label="Roadmap" ref={panel}>
    <h2>{view?.project.split(/[\\/]/u).filter(Boolean).at(-1) ?? 'Roadmap'}<InlineWarning message={error}/></h2>
    {!!view?.skipped && <p role="status">Work could not be loaded from {view.skipped} {view.skipped === 1 ? 'conversation' : 'conversations'}.</p>}
    {details.detail ?? <>
    {view?.phases.length === 0 && <p>No roadmap yet. Ask Leader to plan the phases with you.</p>}
    {view?.phases.map(phase => {
      const run = phase.runs?.at(-1)
      return <article key={phase.key} className="symphonai-work-entry">
        <h3 className="symphonai-split-line"><span>Phase {phase.position} {phase.title}</span>
          <span style={{ color: workStateColor(phase.state) }} title={phase.loop && `${phase.loop.id} on ${phase.loop.branch}`}>{phase.state}</span></h3>
        <p>Gives: {phase.gives}</p>
        <p>Check: {phase.check}</p>
        {phase.note && <p>{phase.note}</p>}
        {phase.loop && run?.session === sessionId && <button type="button" onClick={() => details.open(phase.loop!.id)}>Open loop</button>}
        {!!view.work[phase.key]?.length && <div className="symphonai-roadmap-work">{view.work[phase.key].map(work)}</div>}
      </article>
    })}
    {!!view?.other.length && <section className="symphonai-roadmap-work" aria-label="Other work">
      <h2>Other work</h2>
      {view.other.map(work)}
    </section>}
    </>}
  </section>
}
