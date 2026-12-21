import { InlineWarning } from './inline-warning.js'
import { useEffect, useRef, useState } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RoadmapWorkView } from '../roadmap.js'
import type { RoadmapWork } from '../read-work.js'
import type { UsageResponse } from '../usage.js'
import type { WorkResponse } from '../work.js'
import { useWorkDetails } from './lanes.js'
import { LoadingStatus, Skeleton } from './skeleton.js'
import { TeamIcon } from './team.js'
import { roadmapWorkState, workStateColor } from './presentation.js'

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

export function RoadmapTab({ sessionId, snapshot, running, usage, backToAgents }: {
  sessionId: SessionId; snapshot?: WorkResponse; running: Set<string>; usage?: UsageResponse
  backToAgents(): void
}) {
  const { view, error } = useRoadmap(sessionId)
  const loading = !view && !error
  const panel = useRef<HTMLElement>(null)
  const details = useWorkDetails({ session: sessionId, snapshot, running, usage, view, panel, backToAgents })
  const work = (row: RoadmapWork) => {
    const state = roadmapWorkState[row.state]
    const label = `${row.kind === 'phase' ? '' : row.id + ' '}${row.title} (${state})`
    return <button key={row.session + '/' + row.id} type="button" className="symphonai-roadmap-row"
      style={{ color: workStateColor(state) }} title={label} aria-label={label}
      onClick={() => details.open(row.id, row.session as SessionId)}>
      {row.kind !== 'phase' && <strong>{row.id}</strong>}<span className="symphonai-roadmap-title">{row.title}</span><TeamIcon state={row.state}/>
    </button>
  }
  return <section className="symphonai-agents-panel symphonai-roadmap" aria-label="Roadmap" ref={panel}>
    <h2>{view?.project.split(/[\\/]/u).filter(Boolean).at(-1) ?? 'Roadmap'}<InlineWarning message={error}/></h2>
    {!!view?.skipped && <p role="status">Work could not be loaded from {view.skipped} {view.skipped === 1 ? 'conversation' : 'conversations'}.</p>}
    <LoadingStatus active={loading && !details.detail}>Loading roadmap</LoadingStatus>
    {details.detail ?? <>
    {loading && <div aria-busy="true">
      {['40%', '52%', '36%'].map(width => <article key={width} className="symphonai-work-entry" aria-hidden="true">
        <h3><Skeleton width={width}/></h3>
        <p><Skeleton width="80%"/></p>
      </article>)}
    </div>}
    {view?.phases.length === 0 && <p>No roadmap yet. Ask Leader to plan the phases with you.</p>}
    {view?.phases.map(phase => {
      const run = phase.runs?.at(-1)
      const phaseRun = phase.phaseRun
      const state = phase.state === 'Done' || phase.state === 'Ready to merge' ? 'Done'
        : phase.state === 'Running' || (phaseRun && phase.state !== 'Planned') ? 'Running' : 'Planned'
      const title = `Phase ${phase.position} ${phase.title}`
      const label = `${title} (${state})`
      const rows = view.work[phase.key]?.filter(row => row.kind === 'spec')
      return <article key={phase.key} className="symphonai-work-entry">
        <h3 style={{ color: workStateColor(state) }} title={label} aria-label={label}>
          {phaseRun ? <button type="button" className="symphonai-roadmap-heading" aria-label={label}
            onClick={() => details.open(phaseRun.id, (run?.session ?? sessionId) as SessionId)}>{title}</button> : title}
        </h3>
        <p>{phase.gives}</p>
        {!!rows?.length && <div className="symphonai-roadmap-work">{rows.map(work)}</div>}
      </article>
    })}
    {!!view?.other.length && <section className="symphonai-roadmap-work" aria-label="Other work">
      <h2>Other work</h2>
      {view.other.map(work)}
    </section>}
    </>}
  </section>
}
