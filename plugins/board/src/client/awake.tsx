import { useEffect, useState } from 'react'

type Awake = { enabled: boolean; held: boolean }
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
  </>
}
