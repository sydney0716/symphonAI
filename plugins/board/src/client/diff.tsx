import { InlineWarning } from './inline-warning.js'
import { useState } from 'react'
import type { DiffResult } from '../diff.js'

export function Changes({ session, item }: { session: string; item: string }) {
  const [result, setResult] = useState<DiffResult>()
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  async function load() {
    setLoading(true)
    setError('')
    try {
      const url = new URL('symphonai/diff', document.baseURI)
      url.search = new URLSearchParams({ session, item }).toString()
      const response = await fetch(url, { cache: 'no-store' })
      if (!response.ok) {
        const body = await response.text()
        let reason = body || response.statusText
        try { reason = JSON.parse(body).message ?? reason } catch { /* Plain text rejection. */ }
        throw new Error(reason)
      }
      setResult(await response.json())
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setLoading(false)
    }
  }
  return <details onToggle={event => {
    if (event.currentTarget.open && !result && !loading) void load()
  }}>
    <summary>Changes<InlineWarning message={error ? `Changes could not be loaded. ${error}` : undefined}/>{loading && ' · Loading…'}</summary>
    {result?.note && <p>{result.note}</p>}
    {result?.files.map((file, index) => {
      const counts = [file.added ? '+' + file.added : '', file.removed ? '−' + file.removed : ''].filter(Boolean).join(' ')
      const stats = file.binary ? 'binary' : [file.status === 'changed' ? '' : file.status, counts].filter(Boolean).join(', ')
      const lines = file.patch?.split('\n') ?? []
      return <details key={index} open={lines.length > 0 && lines.length <= 300}>
        <summary>{file.path}{stats && ' (' + stats + ')'}</summary>
        {file.patch && <pre style={{overflow: 'auto'}}>{lines.map((line, number) =>
          <span key={number} style={{ color: /^\+(?!\+\+)/u.test(line) ? 'var(--dsh-success, #268342)' : /^-(?!--)/u.test(line) ? 'var(--dsh-danger, #c04444)' : undefined }}>{line}{'\n'}</span>
        )}{file.cut && 'Diff cut here.'}</pre>}
      </details>
    })}
  </details>
}
