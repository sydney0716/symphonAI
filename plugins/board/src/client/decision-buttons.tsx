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
  const [message, setMessage] = useState('')
  async function send(input: object) {
    setBusy(true)
    setMessage('')
    try {
      const response = await fetch(new URL('symphonai/decide', document.baseURI), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session, ...input }),
      })
      const result = await response.json()
      setMessage(result.message)
      if (result.ok) setEditing(false)
    } catch {
      setMessage('Decision could not be sent.')
    } finally {
      setBusy(false)
      refreshWork(session)
    }
  }
  const answer = (label: string, custom?: string) => send({ kind: 'answer', key: pending?.key, selected: [label], custom })
  return <>
    {card.lane === 'Needs you' && pending?.options.map(option => <div key={option.label}>
      <button disabled={busy || stopped} onClick={() => pending.custom && option.label === 'Keep planning' ? setEditing(true) : void answer(option.label)}>{option.label}</button>
      {option.description && <small> {option.description}</small>}
    </div>)}
    {pending?.custom && editing && <form onSubmit={event => { event.preventDefault(); void answer('Keep planning', note) }}>
      <input aria-label="What should change?" placeholder="What should change?" value={note} onChange={event => setNote(event.target.value)} disabled={busy || stopped}/>
      <button disabled={busy || stopped}>Send</button>
    </form>}
    {card.lane === 'Needs you' && !pending && card.entry?.plan && <p>Answer this plan in the chat.</p>}
    {card.loop?.state === 'kept' && !card.loop.merged && !card.loop.left && <>
      <button disabled={busy || stopped} onClick={() => void send({ kind: 'merge', loop: card.id })}>Merge</button><small> into your current branch</small>
      <button disabled={busy || stopped} onClick={() => void send({ kind: 'leave', loop: card.id })}>Leave on branch</button>
    </>}
    {message && <p role="status">{message}</p>}
  </>
}
