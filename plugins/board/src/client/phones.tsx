import { hubSettings, useHubSettings } from './hub-settings.js'
import { useEffect, useRef, useState } from 'react'
import { Button, Input, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import { SettingsActions, SettingsMenuItem, SettingsWarning } from './settings-controls.js'

type PhoneStatus = {
  enabled: boolean
  pairingId?: string
  devices: { id: string; name: string; expires: string; addedAt?: string }[]
}
type PhoneBridge = { phone?(action: 'pairing-qr', data: string): Promise<unknown> }
type Pairing = { id: string; expires: number; openedAt: number; png: string }

async function phoneFetch<T>(body?: Record<string, unknown>): Promise<T> {
  return hubSettings<T>('/symphonai/phone', body)
}

export function Phones() {
  const hub = useHubSettings()
  const readOnly = window.symphonaiShell?.readOnlyPreview
  const phone = (window.symphonaiShell as PhoneBridge | undefined)?.phone
  const [status, setStatus] = useState<PhoneStatus>()
  const [adding, setAdding] = useState(false)
  const [name, setName] = useState('')
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const [remove, setRemove] = useState<PhoneStatus['devices'][number]>()
  const [pairing, setPairing] = useState<Pairing>()
  const [seconds, setSeconds] = useState(0)
  const attempt = useRef<{ id?: string }>()

  useEffect(() => {
    if (!phone) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    const load = async () => {
      try {
        const requestedAt = Date.now()
        const next = await phoneFetch<PhoneStatus>()
        if (active) {
          setStatus(next)
          if (!next.enabled) setAdding(false)
          setPairing(current => current && requestedAt >= current.openedAt && next.pairingId !== current.id ? undefined : current)
        }
      } catch { /* Changes are checked again after the connection returns. */ }
      if (active) timer = setTimeout(() => { void load() }, 3000)
    }
    void load()
    return () => { active = false; clearTimeout(timer) }
  }, [phone, hub.id, hub.unavailable])

  useEffect(() => () => {
    const inFlight = attempt.current
    attempt.current = undefined
    if (inFlight?.id) void phoneFetch({ action: 'cancel', id: inFlight.id }).catch(() => {})
  }, [])

  useEffect(() => {
    if (!pairing) return
    const tick = () => setSeconds(Math.max(0, Math.ceil((pairing.expires - Date.now()) / 1000)))
    tick()
    const timer = setInterval(tick, 250)
    return () => clearInterval(timer)
  }, [pairing])

  if (!status || !phone) return null
  const run = async (operation: () => Promise<void>, failure: string) => {
    if (readOnly || hub.unavailable) return
    setSaving(true)
    setMessage('')
    try { await operation() }
    catch { setMessage(failure) }
    finally { setSaving(false) }
  }
  const cancelPairing = () => {
    const id = attempt.current?.id ?? pairing?.id ?? status.pairingId
    attempt.current = undefined
    setAdding(false)
    setPairing(undefined)
    setName('')
    if (id) void run(async () => {
      await phoneFetch({ action: 'cancel', id })
      setStatus(await phoneFetch<PhoneStatus>())
    }, 'Could not cancel pairing.')
  }
  const beginPairing = () => run(async () => {
    const current: { id?: string } = {}
    attempt.current = current
    const next = await phoneFetch<{ id: string; code: string; expires: number; address: string }>({ action: 'add', name })
    if (attempt.current !== current) { await phoneFetch({ action: 'cancel', id: next.id }); return }
    current.id = next.id
    try {
      const png = await phone('pairing-qr', next.address + ' ' + next.code)
      if (typeof png !== 'string') throw new Error('Could not draw the pairing code.')
      if (attempt.current === current) {
        setSeconds(Math.max(0, Math.ceil((next.expires - Date.now()) / 1000)))
        setPairing({ id: next.id, expires: next.expires, openedAt: Date.now(), png })
      }
    } catch (error) {
      await phoneFetch({ action: 'cancel', id: next.id })
      attempt.current = undefined
      throw error
    }
  }, 'Could not start pairing.')
  const showQr = adding && pairing && seconds > 0

  return <section aria-labelledby="symphonai-phones">
    <header className="symphonai-settings-heading"><h3 id="symphonai-phones">Phones</h3>
      {status.enabled && <Button variant="outline" size="sm" aria-label="Add phone" title="Add phone"
        disabled={saving || hub.unavailable || readOnly} onClick={() => { setMessage(''); setAdding(true) }}>+</Button>}
    </header>
    <div className="symphonai-settings-table-frame"><table className="symphonai-settings-table">
      <thead><tr><th scope="col">Name</th><th scope="col">Added</th><th scope="col">Expires</th><th aria-label="Actions"/></tr></thead>
      <tbody>{status.devices.map(device => <tr key={device.id}>
        <th scope="row">{device.name}</th>
        <td>{device.addedAt ? new Date(device.addedAt).toLocaleDateString() : '–'}</td>
        <td>{new Date(device.expires).toLocaleDateString()}</td>
        <td className="symphonai-settings-action-cell">{!hub.unavailable && <SettingsActions label={`Actions for ${device.name}`}>
          <SettingsMenuItem disabled={saving || hub.unavailable || readOnly} onClick={() => { setMessage(''); setRemove(device) }}>Remove</SettingsMenuItem>
        </SettingsActions>}</td>
      </tr>)}</tbody>
    </table></div>
    {adding && status.enabled && <Modal open title="Add phone" onClose={cancelPairing} closeLabel="Cancel" className="symphonai-settings-modal">
      {showQr ? <>
        <div className="symphonai-split-line">
          <span>Scan with the SymphonAI Android app or your phone’s camera</span>
          <span>{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</span>
        </div>
        <img className="symphonai-phones-qr" alt="Phone pairing QR code" src={'data:image/png;base64,' + pairing.png}/>
        <div className="symphonai-settings-form-actions"><Button size="sm" onClick={cancelPairing}>Cancel</Button></div>
      </> : status.pairingId ? <Button size="sm" onClick={cancelPairing}>Cancel active pairing</Button> : <form className="symphonai-settings-form"
        onSubmit={event => { event.preventDefault(); void beginPairing() }}>
        <label>Phone name<Input data-modal-autofocus="" required maxLength={64} value={name} onChange={event => setName(event.target.value)}/></label>
        <div className="symphonai-settings-form-actions"><SettingsWarning message={message}/>
          <Button size="sm" onClick={cancelPairing}>Cancel</Button>
          <Button size="sm" variant="primary" type="submit" disabled={saving || hub.unavailable}>Show QR code</Button>
        </div>
      </form>}
    </Modal>}
    {remove && <Modal open title={`Remove ${remove.name}?`}
      onClose={() => { if (!saving) setRemove(undefined) }} closeLabel="Cancel"
      footer={<><SettingsWarning message={message}/><Button disabled={saving} onClick={() => setRemove(undefined)}>Cancel</Button>
        <Button variant="primary" disabled={saving || hub.unavailable} onClick={() => {
          void run(async () => {
            await phoneFetch({ action: 'remove', id: remove.id })
            setStatus(await phoneFetch<PhoneStatus>())
            setRemove(undefined)
          }, 'Could not remove the phone.')
        }}>Remove</Button></>}/>}
  </section>
}
