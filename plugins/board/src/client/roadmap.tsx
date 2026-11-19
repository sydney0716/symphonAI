import { useEffect, useState } from 'react'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RoadmapView } from '../roadmap.js'

type Goal = RoadmapView['goals'][number]
type Edit = 'edit' | 'done' | 'block' | 'remove'

export async function startGoal(sessions: ISessions, project: string, goal: Goal, link: (target: SessionId) => Promise<void>, open: (target: SessionId) => void) {
  const target = await sessions.create({ cwd: project, agentPreset: 'leader' })
  await link(target)
  const reference = sessions.retain(target, { source: 'symphonaiAgents' })
  try {
    open(target)
    const { session } = await reference.ready
    const result = await session.command('/plan ' + goal.id + ': ' + goal.title + (goal.description ? '\n\n' + goal.description : ''))
    if (!result.ok || !result.value.matched) throw new Error('Planning did not start. Open the conversation and send the goal with /plan.')
  } finally {
    reference.release()
  }
}

function GoalCard({ goal, index, count, busy, run, start, open }: {
  goal: Goal; index: number; count: number; busy: boolean
  run(action: object): Promise<boolean>; start(): void; open(session: string): void
}) {
  const [mode,setMode] = useState<Edit>()
  const [more,setMore] = useState(false)
  const [title,setTitle] = useState('')
  const [description,setDescription] = useState('')
  const [note,setNote] = useState('')
  const current = goal.tries?.at(-1)
  const begin = (edit: Edit) => {
    setTitle(goal.title)
    setDescription(goal.description ?? '')
    setNote('')
    setMode(edit)
  }
  const save = async () => {
    const update = mode === 'edit' ? { title, description } : mode === 'done' ? { done: true, done_note: note || undefined } : { blocked: note }
    const ok = await run(mode === 'remove' ? {action:'remove',id:goal.id} : {action:'update',id:goal.id,...update})
    if (ok) setMode(undefined)
  }
  return <article className="symphonai-work-entry">
    <h3>{goal.id} · {goal.title}</h3>
    <p>{goal.state}{goal.loop && ` · ${goal.loop.id} on ${goal.loop.branch}`}</p>
    {goal.note && <p>{goal.note}</p>}
    {goal.description && <>
      <p style={more ? undefined : {display:'-webkit-box',WebkitLineClamp:3,WebkitBoxOrient:'vertical',overflow:'hidden'}}>{goal.description}</p>
      <button onClick={() => setMore(!more)}>{more ? 'Less' : 'More'}</button>
    </>}
    <fieldset disabled={busy}>
      {(goal.state === 'Planned' || (goal.state === 'Blocked' && !current))
        ? <button onClick={start}>{current ? 'Start again' : 'Start'}</button>
        : current && <button onClick={() => open(current.session)}>Open conversation</button>}
      <button onClick={() => begin('edit')}>Edit</button>
      <button disabled={index === 0} onClick={() => void run({action:'move',id:goal.id,position:index})}>Up</button>
      <button disabled={index === count - 1} onClick={() => void run({action:'move',id:goal.id,position:index+2})}>Down</button>
      {!goal.done && <button onClick={() => begin('done')}>Mark done</button>}
      {goal.blocked ? <button onClick={() => void run({action:'update',id:goal.id,blocked:null})}>Unblock</button> : <button onClick={() => begin('block')}>Block</button>}
      <button onClick={() => begin('remove')}>Remove</button>
      {mode && <div>
        {mode === 'edit' && <>
          <label>Title <input value={title} maxLength={120} onChange={event => setTitle(event.target.value)}/></label>
          <label>Description <textarea value={description} maxLength={2000} onChange={event => setDescription(event.target.value)}/></label>
        </>}
        {mode === 'remove' && <p>Remove {goal.id}?</p>}
        {(mode === 'done' || mode === 'block') && <label>{mode === 'done' ? 'Note (optional)' : 'Reason'} <input value={note} maxLength={mode === 'done' ? 2000 : 300} onChange={event => setNote(event.target.value)}/></label>}
        <button onClick={() => void save()}>{mode === 'remove' ? 'Remove' : 'Save'}</button>
        <button onClick={() => setMode(undefined)}>Cancel</button>
      </div>}
    </fieldset>
  </article>
}

async function request(session: string, action?: object): Promise<RoadmapView> {
  const url = new URL('symphonai/roadmap',document.baseURI)
  if (!action) url.searchParams.set('session',session)
  const response = await fetch(url, action ? {
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({session,...action}),
  } : {cache:'no-store'})
  const data = await response.json()
  if (!response.ok) throw new Error(data.message ?? 'The roadmap could not be loaded.')
  return data
}

export function RoadmapTab({ sessionId, sessions, open }: {sessionId:SessionId; sessions:ISessions; open(id:SessionId):void}) {
  const [view,setView] = useState<RoadmapView>()
  const [error,setError] = useState('')
  const [busy,setBusy] = useState(false)
  const [title,setTitle] = useState('')
  const [description,setDescription] = useState('')
  useEffect(() => {
    let alive = true
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      try {
        const data = await request(sessionId)
        if (alive) setView(data)
      } catch (cause) {
        if (alive) setError(String(cause instanceof Error ? cause.message : cause))
      } finally {
        if (alive) timer = setTimeout(() => void poll(),2500)
      }
    }
    if (!busy) void poll()
    return () => { alive = false; clearTimeout(timer) }
  },[sessionId,busy])
  async function perform(action: () => Promise<void>) {
    setBusy(true)
    setError('')
    try {
      await action()
      return true
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      return false
    } finally {
      setBusy(false)
    }
  }
  const run = (action: object) => perform(async () => setView(await request(sessionId,action)))
  return <section className="symphonai-agents-panel" aria-label="Roadmap">
    <h2>{view ? view.project.split(/[\\/]/u).filter(Boolean).at(-1) ?? view.project : 'Roadmap'}</h2>
    {error && <p role="status">{error}</p>}
    {view?.goals.map((goal,index) => <GoalCard key={goal.id} goal={goal} index={index} count={view.goals.length} busy={busy} run={run}
      open={id => open(id as SessionId)} start={() => void perform(() => startGoal(sessions,view.project,goal,async target => {
        setView(await request(sessionId,{action:'start',id:goal.id,target}))
      },open))}/>)}
    <form onSubmit={async event => {
      event.preventDefault()
      if (await run({action:'add',title,description})) { setTitle(''); setDescription('') }
    }}>
      <fieldset disabled={busy || !view}>
        <legend>Add goal</legend>
        <label>Title <input value={title} required maxLength={120} onChange={event => setTitle(event.target.value)}/></label>
        <label>Description <textarea value={description} maxLength={2000} onChange={event => setDescription(event.target.value)}/></label>
        <button>Add</button>
      </fieldset>
    </form>
  </section>
}
