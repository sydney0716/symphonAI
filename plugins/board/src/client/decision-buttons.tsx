import { InlineWarning } from './inline-warning.js'
import { useState } from 'react'
import type { PendingDecision } from '../work.js'
import type { Card } from './lanes.js'
import { refreshWork } from './use-work.js'

export function DecisionButtons({ card, session, pending, stopped }: {
  card: Card; session: string; pending?: PendingDecision; stopped?: boolean
}) {
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState(false)
  const [note, setNote] = useState('')
  const [message, setMessage] = useState<{ text: string; failed?: boolean }>()
  async function send(input: object) {
    if (window.symphonaiShell?.readOnlyPreview) return
    setBusy(true)
    setMessage(undefined)
    try {
      const response = await fetch(new URL('symphonai/decide', document.baseURI), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session, ...input }),
      })
      const result = await response.json()
      setMessage({ text: result.message, failed: !result.ok })
      if (result.ok) setEditing(false)
    } catch {
      setMessage({ text: 'Decision could not be sent.', failed: true })
    } finally {
      setBusy(false)
      refreshWork(session)
    }
  }
  const answer = (label: string, custom?: string) => send({ kind: 'answer', key: pending?.key, selected: [label], custom })
  return <div className="symphonai-decisions">
    {card.lane === 'Question' && pending?.options.map(option => <div key={option.label}>
      <button title={option.description} disabled={busy || stopped} onClick={() => pending.custom && option.label === 'Keep planning' ? setEditing(true) : void answer(option.label)}>{option.label}</button>
    </div>)}
    {pending?.custom && editing && <form onSubmit={event => { event.preventDefault(); void answer('Keep planning', note) }}>
      <input aria-label="What should change?" placeholder="What should change?" value={note} onChange={event => setNote(event.target.value)} disabled={busy || stopped}/>
      <button disabled={busy || stopped}>Send</button>
    </form>}
    {card.lane === 'Question' && !pending && card.entry?.plan && <p>Answer this plan in the chat.</p>}
    {card.phaseRun?.state === 'kept' && !card.phaseRun.merged && !card.phaseRun.left && <>
      <button disabled={busy || stopped} onClick={() => void send({ kind: 'merge', phaseRun: card.id })} title="Merge into your current branch">Merge</button>
      <button disabled={busy || stopped} onClick={() => void send({ kind: 'leave', phaseRun: card.id })}>Leave on branch</button>
    </>}
    {message?.failed ? <InlineWarning message={message.text}/> : message && <span role="status">{message.text}</span>}
  </div>
}
