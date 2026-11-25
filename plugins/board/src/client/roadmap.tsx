import { InlineWarning } from './inline-warning.js'
import { useEffect, useState } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RoadmapView } from '../roadmap.js'

export function useRoadmap(sessionId: string, enabled = true) {
  const [view, setView] = useState<RoadmapView>()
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
        setView(data)
        setError('')
      } catch (cause) {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause))
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void refresh(), 2500)
      }
    }
    if (enabled) void refresh()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [sessionId, enabled])
  return { view, error }
}

export function RoadmapTab({ sessionId, open }: { sessionId: SessionId; open(id: SessionId): void }) {
  const { view, error } = useRoadmap(sessionId)
  return <section className="symphonai-agents-panel" aria-label="Roadmap">
    <h2>{view?.project.split(/[\\/]/u).filter(Boolean).at(-1) ?? 'Roadmap'}<InlineWarning message={error}/></h2>
    {view?.phases.length === 0 && <p>No roadmap yet. Ask Orchestration to plan the phases with you.</p>}
    {view?.phases.map(phase => {
      const run = phase.runs?.at(-1)
      return <article key={phase.key} className="symphonai-work-entry">
        <h3>Phase {phase.position} · {phase.title} · <span title={phase.loop && `${phase.loop.id} on ${phase.loop.branch}`}>{phase.state}</span></h3>
        <p>Gives: {phase.gives}</p>
        <p>Check: {phase.check}</p>
        {phase.note && <p>{phase.note}</p>}
        {run && run.session !== sessionId && <button onClick={() => open(run.session as SessionId)}>Open conversation</button>}
      </article>
    })}
  </section>
}
