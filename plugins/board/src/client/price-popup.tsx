import { InlineWarning } from './inline-warning.js'
import { useEffect, useRef, useState } from 'react'
import { tokenFields } from '../prices.js'
import type { PriceTableRow } from '../usage.js'

const columns = [
  ['name', 'Model'], ['providerName', 'Provider'],
  ...tokenFields.map((field, index) => [field, ['Input', 'Output', 'Cache read', 'Cache write'][index]] as const),
] as const
type Column = typeof columns[number][0]
const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 8 })

export function PricePopup({ providerIds, close }: { providerIds: string[]; close(): void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [rows, setRows] = useState<PriceTableRow[]>()
  const [error, setError] = useState(false)
  const [search, setSearch] = useState('')
  const [sort, setSort] = useState<{ key: Column; descending: boolean }>({ key: 'name', descending: false })
  const selection = JSON.stringify(providerIds)
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  useEffect(() => {
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !dialog.current?.open) return
      event.preventDefault()
      event.stopPropagation()
      close()
    }
    window.addEventListener('keydown', dismiss, true)
    return () => window.removeEventListener('keydown', dismiss, true)
  }, [close])
  useEffect(() => {
    const controller = new AbortController()
    const url = new URL('symphonai/prices', document.baseURI)
    for (const id of JSON.parse(selection) as string[]) url.searchParams.append('provider', id)
    setRows(undefined)
    setError(false)
    void fetch(url, { cache: 'no-store', signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error('Prices unavailable.')
      const next = await response.json() as PriceTableRow[]
      if (!controller.signal.aborted) setRows(next)
    }).catch(() => { if (!controller.signal.aborted) setError(true) })
    return () => controller.abort()
  }, [selection])
  const name = (row: PriceTableRow) => row.tier ? `${row.name} · ${row.tier}` : row.name
  const cell = (row: PriceTableRow, key: Column) => key === 'name' ? name(row)
    : key === 'providerName' ? row.providerName : row.prices[key]
  const query = search.trim().toLocaleLowerCase()
  const visible = rows?.filter(row => [name(row), row.model, row.providerName].some(value =>
    value.toLocaleLowerCase().includes(query))).sort((a, b) => {
    const left = cell(a, sort.key), right = cell(b, sort.key)
    if (left === undefined || right === undefined) return left === right ? 0 : left === undefined ? 1 : -1
    const order = typeof left === 'number' && typeof right === 'number' ? left - right : String(left).localeCompare(String(right))
    return sort.descending ? -order : order
  })
  return <dialog ref={dialog} className="symphonai-price-popup" aria-label="Model prices" onCancel={event => { event.preventDefault(); close() }}
    onClick={event => { if (event.target === event.currentTarget) close() }}>
    <div className="symphonai-price-content">
      <header className="settings-heading"><h3>Model prices · USD per million tokens<InlineWarning message={error ? 'Prices are unavailable.' : undefined}/></h3>
        <button type="button" aria-label="Close prices" onClick={close}>×</button></header>
      <input aria-label="Search prices" type="search" placeholder="Search models or providers" value={search}
        onChange={event => setSearch(event.currentTarget.value)}/>
      {error ? null : !rows ? <p role="status">Loading prices…</p>
        : !visible?.length ? <p role="status">{rows.length ? 'No matching models.' : 'No models for configured API keys.'}</p>
        : <table className="settings-table"><thead><tr>{columns.map(([key, label]) =>
          <th scope="col" key={key} aria-sort={sort.key === key ? sort.descending ? 'descending' : 'ascending' : undefined}>
            <button type="button" onClick={() => setSort({ key, descending: sort.key === key && !sort.descending })}>{label}
              {sort.key === key && <span aria-hidden="true">{sort.descending ? ' ↓' : ' ↑'}</span>}</button></th>)}</tr></thead>
          <tbody>{visible.map(row => <tr key={JSON.stringify([row.provider, row.model, row.tier])}>
            {columns.map(([key]) => {
              const value = cell(row, key)
              return <td key={key}>{typeof value === 'number' ? '$' + number.format(value) : value ?? '—'}</td>
            })}
          </tr>)}</tbody></table>}
    </div>
  </dialog>
}
