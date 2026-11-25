import { useEffect, useState } from 'react'

type Permission = { command: string }
type Awake = { held: boolean; needsPermission: boolean; permission?: Permission }
const route = () => new URL('symphonai/keep-awake', document.baseURI)

function useAwake() {
  const [value, setValue] = useState<Awake>()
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
  }, [])
  return value
}

export function AwakeIndicator() {
  const value = useAwake()
  return value?.held ? <span title="Ubuntu is staying awake while agents work" aria-label="Ubuntu sleep is inhibited">Awake</span> : null
}

export function AwakeSetting() {
  const value = useAwake()
  const [message, setMessage] = useState('')
  if (!value?.needsPermission) return null
  const command = value.permission?.command
  return <div aria-label="Ubuntu sleep permission">
    {command ? <div className="settings-cell">
      <span>Keep-awake needs permission</span>
      <code style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '55%' }} title={command}>{command}</code>
      <button type="button" onClick={async () => {
        try { await navigator.clipboard.writeText(command); setMessage('Copied') }
        catch { setMessage('Could not copy the command.') }
      }}>Copy command</button>
      {message && <small role="status">{message}</small>}
    </div> : <p>Keep-awake needs permission. See Keeping Ubuntu awake in the README.</p>}
  </div>
}
