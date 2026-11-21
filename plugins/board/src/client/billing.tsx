import { useEffect, useRef, useState } from 'react'
import type { BillingView } from '../billing.js'

const eventName = 'symphonai-billing-changed'
export const billingChanged = () => window.dispatchEvent(new Event(eventName))
const billingUrl = (suffix = '') => new URL(`symphonai/billing${suffix}`, document.baseURI)
const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 4 })
const numbers = new Intl.NumberFormat('en-US')
const money = (value: number | null) => value === null ? '—' : dollars.format(value)

export function BillingTable({ view }: { view: BillingView }) {
  return <>
    <p>{view.scope}</p>
    {view.message && <p role="status">{view.message === 'Set an Anthropic admin key to load billing.'
      ? 'No admin key set. Add one in Settings → SymphonAI.' : view.message}</p>}
    {view.rows.length > 0 && <div className="symphonai-cost-table">
      <table aria-label="Anthropic daily billing">
        <thead><tr>{['Day (UTC)', 'Model', 'Billed USD', 'List-price USD', 'Billed tokens', 'Estimated USD', 'Comparison'].map(text =>
          <th key={text} scope="col">{text}</th>)}</tr></thead>
        <tbody>{view.rows.map(row => <tr key={JSON.stringify([row.date, row.model])}>
          <th scope="row">{row.date}</th><td>{row.model ?? 'Unspecified'}</td>
          <td>{money(row.billed)}</td><td>{money(row.list)}</td><td>{row.tokens === null ? '—' : numbers.format(row.tokens)}</td>
          <td>{row.estimated === null ? 'Price unknown' : money(row.estimated) + ' estimated'}</td>
          <td>{row.different ? 'Difference > 10%' : '—'}</td>
        </tr>)}</tbody>
      </table>
    </div>}
    {view.data_refreshed_at && <p>Complete up to <time dateTime={view.data_refreshed_at}>{view.data_refreshed_at}</time>; newer usage can take up to a day to appear.</p>}
  </>
}

export function BillingPanel() {
  const [view, setView] = useState<BillingView>()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const load = useRef<(refresh?: boolean) => void>(() => {})
  useEffect(() => {
    let active: AbortController | undefined
    const fetchView = (refresh = false) => {
      if (!refresh && active) return
      active?.abort()
      const controller = new AbortController()
      active = controller
      setBusy(true)
      setMessage('')
      void fetch(billingUrl(), { method: refresh ? 'POST' : 'GET', credentials: 'same-origin', cache: 'no-store', signal: controller.signal })
        .then(async response => {
          if (!response.ok) throw new Error('Billing unavailable.')
          const value = await response.json() as BillingView
          if (!controller.signal.aborted) setView(value)
        })
        .catch(() => { if (!controller.signal.aborted) setMessage('Billing data could not be loaded.') })
        .finally(() => {
          if (controller.signal.aborted) return
          active = undefined
          setBusy(false)
        })
    }
    load.current = fetchView
    const changed = () => {
      active?.abort()
      active = undefined
      setView(undefined)
      fetchView()
    }
    window.addEventListener(eventName, changed)
    fetchView()
    const timer = window.setInterval(() => fetchView(), 60000)
    return () => {
      window.removeEventListener(eventName, changed)
      window.clearInterval(timer)
      active?.abort()
    }
  }, [])
  return <section aria-label="Billing">
    <h2>Billing</h2>
    <button type="button" onClick={() => load.current(true)} disabled={busy}>Refresh</button>
    {message && <p role="status">{message}</p>}
    {busy && !view && <p role="status">Loading billing…</p>}
    {view && <BillingTable view={view}/>}
  </section>
}

type Presence = { configured: boolean; writable: boolean }
export function AdminKeyField() {
  const input = useRef<HTMLInputElement>(null)
  const [presence, setPresence] = useState<Presence>()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    void fetch(billingUrl('/credential'), { credentials: 'same-origin', cache: 'no-store', signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error('Credential store unavailable.')
        const state = await response.json() as Presence
        if (!controller.signal.aborted) setPresence(state)
      })
      .catch(() => { if (!controller.signal.aborted) setMessage('The credential store is unavailable.') })
    return () => controller.abort()
  }, [])
  const change = async (method: 'POST' | 'DELETE') => {
    const key = input.current?.value.trim()
    if (method === 'POST' && !key) { setMessage('Enter an Anthropic admin key.'); return }
    if (input.current) input.current.value = ''
    setBusy(true)
    setMessage('')
    try {
      const response = await fetch(billingUrl('/credential'), {
        method, credentials: 'same-origin', cache: 'no-store',
        ...(method === 'POST' ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key }) } : {}),
      })
      if (!response.ok) {
        setMessage(response.status === 400 ? 'Enter a valid Anthropic admin key.' : 'The credential could not be updated.')
        return
      }
      setPresence(await response.json() as Presence)
      billingChanged()
    } catch { setMessage('The credential could not be updated.') }
    finally { setBusy(false) }
  }
  return <>
    <label>Anthropic admin key <input ref={input} type="password" autoComplete="new-password" maxLength={1024} disabled={busy || !presence?.writable}/></label>
    {presence && <span>{presence.configured ? 'Key set' : 'No key set'}</span>}
    <button type="button" disabled={busy || !presence?.writable} onClick={() => { void change('POST') }}>Save key</button>
    <button type="button" disabled={busy || !presence?.writable || !presence.configured} onClick={() => { void change('DELETE') }}>Remove</button>
    {message && <p role="status">{message}</p>}
  </>
}
