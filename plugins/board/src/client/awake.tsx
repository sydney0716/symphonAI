import { useEffect, useState } from 'react'

type Permission = { rule: string; command: string }
type Awake = { enabled: boolean; held: boolean; working: boolean; needsPermission: boolean; permission?: Permission }
const route = () => new URL('symphonai/keep-awake', document.baseURI)

function useAwake() {
  const [value, setValue] = useState<Awake>()
  const [refresh, setRefresh] = useState(0)
  useEffect(() => {
    const bridge = window.symphonaiShell as { computer?: { remote: boolean } } | undefined
    if (bridge?.computer?.remote === false) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const load = async () => {
      try {
        const response = await fetch(route(), { cache: 'no-store', signal: controller.signal })
        if (response.status === 404) return
        if (response.ok) {
          const status = await response.json() as Awake
          if (!controller.signal.aborted) setValue(status)
        }
      } catch { /* Recover on the next poll after a connection change. */ }
      if (!controller.signal.aborted) timer = setTimeout(() => { void load() }, 2000)
    }
    void load()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [refresh])
  return { value, setValue, reload: () => setRefresh(version => version + 1) }
}

export function AwakeIndicator() {
  const { value } = useAwake()
  return value?.held ? <span title="Ubuntu is staying awake while agents work" aria-label="Ubuntu sleep is inhibited">Awake</span> : null
}

function PermissionHelp({ rule, command }: Permission) {
  const [message, setMessage] = useState('')
  return <>
    <p>This rule allows only the Ubuntu server’s user to inhibit sleep.</p>
    <pre aria-label="PolicyKit rule" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{rule}</pre>
    <p>Run this command in a terminal on Ubuntu. The next time agents start working, SymphonAI will try again.</p>
    <pre aria-label="Ubuntu terminal command" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{command}</pre>
    <button type="button" onClick={async () => {
      try {
        await navigator.clipboard.writeText(command)
        setMessage('Command copied.')
      } catch { setMessage('Could not copy. Select the command to copy it manually.') }
    }}>Copy command</button>
    {message && <p role="status">{message}</p>}
  </>
}

export function AwakeSetting() {
  const { value, setValue, reload } = useAwake()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(false)
  if (!value) return null
  return <>
    <label><input type="checkbox" checked={value.enabled} disabled={saving} onChange={async event => {
      const enabled = event.currentTarget.checked
      setSaving(true)
      setError(false)
      try {
        const response = await fetch(route(), { method: 'POST', cache: 'no-store',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(enabled) })
        if (!response.ok) throw new Error()
        setValue(await response.json() as Awake)
        reload()
      } catch { setError(true) }
      finally { setSaving(false) }
    }}/> Keep ubuntu awake while agents work</label>
    {error && <p role="alert">Could not save the keep-awake setting.</p>}
    {value.enabled && value.needsPermission && <section aria-label="Ubuntu sleep permission">
      <p><strong>Needs a one-time permission</strong></p>
      {value.permission
        ? <PermissionHelp key={value.permission.command} {...value.permission}/>
        : <p>Could not determine the PolicyKit version or server user. See Keeping Ubuntu awake in the README.</p>}
    </section>}
    {value.enabled && value.working && <p>Keep-awake is working.</p>}
  </>
}
