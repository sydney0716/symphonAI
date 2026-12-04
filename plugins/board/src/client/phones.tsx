import { hubSettings, useHubSettings } from './hub-settings.js'
import { useEffect, useRef, useState } from 'react'
import { Button, Input, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import { SettingsActions, SettingsMenuItem, SettingsSelect, SettingsWarning } from './settings-controls.js'

type PhoneStatus = {
  enabled: boolean
  domain?: string
  externalPort?: number
  addressKind?: 'duckdns' | 'cloudflare'
  addressChoices?: boolean
  route?: 'direct' | 'relay'
  relayHost?: string
  sshUser?: string
  lan?: string
  certificate?: string
  pairingId?: string
  pushKeySet?: boolean
  devices: { id: string; name: string; expires: string; addedAt?: string }[]
}
type PhoneBridge = { phone?(action: 'pairing-qr' | 'check' | 'reconnect', data?: string): Promise<unknown> }
type Dialog = 'setup-first' | 'change' | 'confirm-address' | 'pair' | 'disable' | 'push-key'
type Pairing = { id: string; expires: number; openedAt: number; png: string }
type PublicCheck = { reachable: boolean; problem?: string; publicTLSFailed?: boolean }
const addressOptions = [{ id: 'duckdns', label: 'DuckDNS' }, { id: 'cloudflare', label: 'Cloudflare' }]
const routeOptions = [{ id: 'direct', label: 'Direct' }, { id: 'relay', label: 'Relay server' }]

async function phoneFetch<T>(body?: Record<string, unknown>): Promise<T> {
  return hubSettings<T>('/symphonai/phone', body)
}

async function checkPublic(phone: NonNullable<PhoneBridge['phone']>, address: string, status: PhoneStatus): Promise<PublicCheck> {
  if (!status.addressChoices) return { reachable: await phone('check', address) === true }
  const result = await phoneFetch<PublicCheck>({ action: 'check' })
  if (result.publicTLSFailed && status.route === 'direct' &&
      await phone('check', address).catch(() => false) === true) return { reachable: true }
  return result
}

export function Phones() {
  const hub = useHubSettings()
  const readOnly = window.symphonaiShell?.readOnlyPreview
  const phone = (window.symphonaiShell as PhoneBridge | undefined)?.phone
  const [status, setStatus] = useState<PhoneStatus>()
  const [dialog, setDialog] = useState<Dialog>()
  const [domain, setDomain] = useState('')
  const [port, setPort] = useState('8443')
  const [addressKind, setAddressKind] = useState('duckdns')
  const [route, setRoute] = useState('direct')
  const [relayHost, setRelayHost] = useState('')
  const [sshUser, setSshUser] = useState('')
  const [publicKey, setPublicKey] = useState('')
  const [relayProblem, setRelayProblem] = useState('')
  const [relayChecked, setRelayChecked] = useState(false)
  const [name, setName] = useState('')
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const [failedDevice, setFailedDevice] = useState<string>()
  const [remove, setRemove] = useState<PhoneStatus['devices'][number]>()
  const [check, setCheck] = useState<PublicCheck & { address: string }>()
  const [pairing, setPairing] = useState<Pairing>()
  const [seconds, setSeconds] = useState(0)
  const attempt = useRef<{ id?: string }>()
  const token = useRef<HTMLInputElement>(null)
  const pushKey = useRef<HTMLInputElement>(null)
  const address = status?.enabled && status.domain && status.externalPort ? `https://${status.domain}:${status.externalPort}/` : undefined
  const editing = dialog === 'setup-first' || dialog === 'change' || dialog === 'confirm-address'
  const relay = editing && route === 'relay'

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
          setPairing(current => current && requestedAt >= current.openedAt && next.pairingId !== current.id ? undefined : current)
        }
      } catch { /* Changes are checked again after the connection returns. */ }
      if (active) timer = setTimeout(() => { void load() }, 3000)
    }
    void load()
    return () => { active = false; clearTimeout(timer) }
  }, [phone, hub.id, hub.unavailable])

  useEffect(() => {
    if (readOnly || !address || !phone || !status) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    const verify = async () => {
      const result = await checkPublic(phone, address, status).catch(() => ({ reachable: false }))
      if (!active) return
      setCheck({ address, ...result })
      timer = setTimeout(() => { void verify() }, 180_000)
    }
    void verify()
    return () => { active = false; clearTimeout(timer) }
  }, [readOnly, address, phone, status?.certificate, status?.addressChoices, status?.addressKind, status?.route, status?.relayHost, status?.sshUser])

  useEffect(() => {
    if (!relay) return
    let active = true
    void phoneFetch<{ publicKey: string }>({ action: 'relay-key' }).then(result => {
      if (active) setPublicKey(result.publicKey)
    }).catch(error => {
      if (active) setRelayProblem(error instanceof Error ? error.message : 'The relay key is unavailable.')
    })
    return () => { active = false }
  }, [relay])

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
  const run = async (operation: () => Promise<void>, deviceId?: string) => {
    if (readOnly || hub.unavailable) return
    setSaving(true)
    setMessage('')
    setFailedDevice(undefined)
    try { await operation() }
    catch (error) {
      setFailedDevice(deviceId)
      setMessage(error instanceof Error ? error.message : 'Phone access is unavailable.')
    } finally { setSaving(false) }
  }
  const edit = (kind: 'setup-first' | 'change') => {
    if (readOnly) return
    setMessage('')
    setDomain(status.domain ?? '')
    setPort(String(status.externalPort ?? 8443))
    setAddressKind(status.addressKind ?? 'duckdns')
    setRoute(status.route ?? 'direct')
    setRelayHost(status.relayHost ?? '')
    setSshUser(status.sshUser ?? '')
    setRelayChecked(false)
    setRelayProblem('')
    setDialog(kind)
  }
  const submitAddress = () => run(async () => {
    await phoneFetch({ action: 'setup', domain: domain.trim().toLowerCase(), externalPort: Number(port),
      addressKind, route, relayHost: relayHost.trim().toLowerCase(), sshUser: sshUser.trim(),
      token: token.current?.value ?? '' })
    setCheck(undefined)
    setStatus(await phoneFetch<PhoneStatus>())
    setDialog(dialog === 'setup-first' ? 'pair' : undefined)
  })
  const resetRelayCheck = () => { setRelayChecked(false); setRelayProblem('') }
  const checkRelay = () => run(async () => {
    resetRelayCheck()
    const result = await phoneFetch<{ problem?: string }>({ action: 'relay-check', externalPort: Number(port),
      relayHost: relayHost.trim().toLowerCase(), sshUser: sshUser.trim() })
    setRelayProblem(result.problem ?? '')
    setRelayChecked(!result.problem)
  })
  const cancelPairing = () => {
    const id = attempt.current?.id ?? pairing?.id ?? status.pairingId
    attempt.current = undefined
    setDialog(undefined)
    setPairing(undefined)
    setName('')
    if (id) void run(async () => {
      await phoneFetch({ action: 'cancel', id })
      setStatus(await phoneFetch<PhoneStatus>())
    })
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
  })
  const warning = message && !dialog && !remove && !failedDevice ? message :
    status.enabled && check?.address === address && check?.reachable === false
      ? check.problem ?? (status.certificate === 'Issued'
        ? `Public check failed. Forward router port ${status.externalPort} to ${status.lan ?? 'the Ubuntu LAN address'} on port ${status.externalPort}.`
        : 'The certificate is unavailable. Verify the address and token in Change address.')
      : undefined
  const showQr = dialog === 'pair' && pairing && seconds > 0
  const close = () => { if (dialog === 'pair') cancelPairing(); else if (!saving) setDialog(undefined) }

  return <section aria-labelledby="symphonai-phones">
    <header className="symphonai-settings-heading"><h3 id="symphonai-phones">Phones<SettingsWarning message={warning}/></h3>
      <div className="symphonai-settings-provider-actions">
        {status.enabled && !hub.unavailable && <SettingsActions label="Phone access actions">
          {status.addressChoices && address && <SettingsMenuItem disabled={saving || hub.unavailable} onClick={() => void run(async () => {
            const result = await checkPublic(phone, address, status)
            setCheck({ ...result, address })
          })}>Check now</SettingsMenuItem>}
          <SettingsMenuItem disabled={saving || hub.unavailable} onClick={() => edit('change')}>Change address</SettingsMenuItem>
          <SettingsMenuItem disabled={saving || hub.unavailable} onClick={() => { if (!readOnly) { setMessage(''); setDialog('disable') } }}>Turn off phone access</SettingsMenuItem>
        </SettingsActions>}
        <Button variant="outline" size="sm" aria-label="Add phone" title="Add phone" disabled={saving || hub.unavailable} onClick={() => {
          if (readOnly) return
          setMessage('')
          if (status.enabled) setDialog('pair')
          else edit('setup-first')
        }}>+</Button>
      </div>
    </header>
    <div className="symphonai-settings-table-frame"><table className="symphonai-settings-table">
      <thead><tr><th scope="col">Name</th><th scope="col">Added</th><th scope="col">Expires</th><th aria-label="Actions"/></tr></thead>
      <tbody>{status.devices.map(device => <tr key={device.id}>
        <th scope="row">{device.name}<SettingsWarning message={failedDevice === device.id ? message : undefined}/></th>
        <td>{device.addedAt ? new Date(device.addedAt).toLocaleDateString() : '–'}</td>
        <td>{new Date(device.expires).toLocaleDateString()}</td>
        <td className="symphonai-settings-action-cell">{!hub.unavailable && <SettingsActions label={`Actions for ${device.name}`}>
          <SettingsMenuItem disabled={saving || hub.unavailable} onClick={() => { if (!readOnly) { setMessage(''); setRemove(device) } }}>Remove</SettingsMenuItem>
        </SettingsActions>}</td>
      </tr>)}</tbody>
    </table></div>
    {status.pushKeySet !== undefined && <div className="symphonai-settings-table-frame"><table className="symphonai-settings-table">
      <tbody><tr><th scope="row">Push key</th><td>{status.pushKeySet ? 'Set' : 'Not set'}</td>
        <td className="symphonai-settings-action-cell"><SettingsActions label="Push key actions">
          <SettingsMenuItem disabled={saving || hub.unavailable || readOnly} onClick={() => { setMessage(''); setDialog('push-key') }}>
            {status.pushKeySet ? 'Replace' : 'Add'}
          </SettingsMenuItem>
          {status.pushKeySet && <SettingsMenuItem disabled={saving || hub.unavailable || readOnly} onClick={() => void run(async () => {
            await phoneFetch({ action: 'push-key', key: null })
            setStatus(await phoneFetch<PhoneStatus>())
          })}>Remove</SettingsMenuItem>}
        </SettingsActions></td>
      </tr></tbody>
    </table></div>}
    {dialog === 'push-key' && <Modal open title="Push key" onClose={close} closeLabel="Cancel" className="symphonai-settings-modal">
      <form className="symphonai-settings-form" onSubmit={event => {
        event.preventDefault()
        void run(async () => {
          await phoneFetch({ action: 'push-key', key: pushKey.current?.value ?? '' })
          setStatus(await phoneFetch<PhoneStatus>())
          setDialog(undefined)
        })
      }}>
        <label>Firebase service-account JSON<Input data-modal-autofocus="" ref={pushKey} type="password" required autoComplete="off"/></label>
        <div className="symphonai-settings-form-actions"><SettingsWarning message={message}/>
          <Button size="sm" onClick={close} disabled={saving}>Cancel</Button>
          <Button size="sm" variant="primary" type="submit" disabled={saving || hub.unavailable}>Save</Button>
        </div>
      </form>
    </Modal>}
    {editing && <Modal open title="Phone access" onClose={close} closeLabel="Cancel" className="symphonai-settings-modal">
      <form className="symphonai-settings-form" onSubmit={event => {
        event.preventDefault()
        if (dialog === 'change' && status.domain !== domain.trim().toLowerCase()) {
          setDialog('confirm-address')
          return
        }
        void submitAddress()
      }}>
        <div className="symphonai-settings-form-status">Address <SettingsSelect label="Address" value={addressKind} items={addressOptions} disabled={saving || hub.unavailable}
          onSelect={id => {
            if (id === addressKind) return
            setAddressKind(id)
            setDomain(id === status.addressKind ? status.domain ?? '' : '')
            if (dialog === 'confirm-address') setDialog('change')
            setMessage('')
          }}/></div>
        <div className="symphonai-settings-form-status">Route <SettingsSelect label="Route" value={route} items={routeOptions} disabled={saving || hub.unavailable}
          onSelect={id => { setRoute(id); resetRelayCheck() }}/></div>
        <label>{addressKind === 'duckdns' ? 'DuckDNS name' : 'Domain or subdomain'}
          <Input key={addressKind} data-modal-autofocus="" required placeholder={addressKind === 'duckdns' ? 'name.duckdns.org' : 'phone.example.com'}
            value={domain} onChange={event => { setDomain(event.target.value); if (dialog === 'confirm-address') setDialog('change') }}/></label>
        <label>{addressKind === 'duckdns' ? 'DuckDNS token' : 'API token with Zone DNS Edit permission'}
          <Input key={addressKind} ref={token} type="password" required={!status.enabled || !!status.addressKind && status.addressKind !== addressKind} autoComplete="off"/></label>
        {relay && <>
          <label>Server address<Input required value={relayHost} onChange={event => { setRelayHost(event.target.value); resetRelayCheck() }}/></label>
          <label>SSH user<Input required value={sshUser} onChange={event => { setSshUser(event.target.value); resetRelayCheck() }}/></label>
        </>}
        <label>Port<Input type="number" required min="1024" max="65535" value={port} onChange={event => { setPort(event.target.value); resetRelayCheck() }}/></label>
        {relay && <>
          <label>Public SSH key<Input readOnly value={publicKey}/></label>
          <code>GatewayPorts clientspecified</code>
          <div className="symphonai-settings-form-status">
            <Button size="sm" disabled={!publicKey || saving} onClick={() => void run(() => navigator.clipboard.writeText(publicKey))}>Copy key</Button>
            <Button size="sm" disabled={!relayHost || !sshUser || !port || saving} onClick={() => void checkRelay()}>Check relay</Button>
            {relayChecked && <span role="status">Relay ready</span>}
            <SettingsWarning message={relayProblem}/>
          </div>
        </>}
        {dialog === 'confirm-address' && <div role="status">Changing the name means phones must pair again.</div>}
        <div className="symphonai-settings-form-actions"><SettingsWarning message={message || (addressKind === 'cloudflare'
          ? 'Cloudflare requires Zone Read and DNS Edit.' : undefined)}/>
          <Button size="sm" onClick={close} disabled={saving || hub.unavailable}>Cancel</Button>
          <Button size="sm" variant="primary" type="submit" disabled={saving || hub.unavailable}>{dialog === 'setup-first' ? 'Continue' : 'Save'}</Button>
        </div>
      </form>
    </Modal>}
    {dialog === 'pair' && <Modal open title="Add phone" onClose={close} closeLabel="Cancel" className="symphonai-settings-modal">
      {showQr ? <>
        <div className="symphonai-split-line">
          <span>Scan with the SymphonAI Android app or your phone’s camera</span>
          <span>{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</span>
        </div>
        <img className="symphonai-phones-qr" alt="Phone pairing QR code" src={'data:image/png;base64,' + pairing.png}/>
        <div className="symphonai-settings-form-actions"><Button size="sm" onClick={close}>Cancel</Button></div>
      </> : status.pairingId ? <Button size="sm" onClick={close}>Cancel active pairing</Button> : <form className="symphonai-settings-form"
        onSubmit={event => { event.preventDefault(); void beginPairing() }}>
        <label>Phone name<Input data-modal-autofocus="" required maxLength={64} value={name} onChange={event => setName(event.target.value)}/></label>
        <div className="symphonai-settings-form-actions"><SettingsWarning message={message}/>
          <Button size="sm" onClick={close}>Cancel</Button>
          <Button size="sm" variant="primary" type="submit" disabled={saving || hub.unavailable}>Show QR code</Button>
        </div>
      </form>}
    </Modal>}
    {(remove || dialog === 'disable') && <Modal open title={remove ? `Remove ${remove.name}?` : 'Turn off phone access?'}
      onClose={() => { if (!saving) { setRemove(undefined); setDialog(undefined) } }} closeLabel="Cancel"
      footer={<><SettingsWarning message={message}/><Button disabled={saving || hub.unavailable} onClick={() => { setRemove(undefined); setDialog(undefined) }}>Cancel</Button>
        <Button variant="primary" disabled={saving || hub.unavailable} onClick={() => {
          void run(async () => {
            await phoneFetch(remove ? { action: 'remove', id: remove.id } : { action: 'disable' })
            setStatus(await phoneFetch<PhoneStatus>())
            setRemove(undefined)
            setDialog(undefined)
          }, remove?.id)
        }}>{remove ? 'Remove' : 'Turn off'}</Button></>}/>}
  </section>
}
