import { hubSettings } from './hub-settings.js'
import { Button, Input, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import { LoadingStatus, SkeletonRows } from './skeleton.js'
import { SettingsWarning } from './settings-controls.js'
import { useEffect, useState } from 'react'
import { tokenFields } from '../prices.js'
import type { PriceTableRow } from '../usage.js'

const columns = [
  ['name', 'Model'], ['providerName', 'Provider'],
  ...tokenFields.map((field, index) => [field, ['Input', 'Output', 'Cache read', 'Cache write'][index]] as const),
] as const
type Column = typeof columns[number][0]
const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 8 })

export function PricePopup({ providerIds, offline, close }: { providerIds: string[]; offline: boolean; close(): void }) {
  const [rows, setRows] = useState<PriceTableRow[]>()
  const [error, setError] = useState(false)
  const [search, setSearch] = useState('')
  const [sort, setSort] = useState<{ key: Column; descending: boolean }>({ key: 'name', descending: false })
  const selection = JSON.stringify(providerIds)
  useEffect(() => {
    const controller = new AbortController()
    const url = new URL('symphonai/prices', document.baseURI)
    for (const id of JSON.parse(selection) as string[]) url.searchParams.append('provider', id)
    setRows(undefined)
    setError(false)
    void hubSettings<PriceTableRow[]>(url.pathname + url.search, undefined, controller.signal).then(next => {
      if (!controller.signal.aborted) setRows(next)
    }).catch(() => { if (!controller.signal.aborted) setError(true) })
    return () => controller.abort()
  }, [selection])
  const loading = !rows && !error && !offline
  const name = (row: PriceTableRow) => row.tier ? `${row.name} (${row.tier})` : row.name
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
  return <Modal open title="Model prices (USD per million tokens)" closeLabel="Close prices" onClose={close}
    className="symphonai-settings-modal symphonai-price-popup">
    <Input data-modal-autofocus="" aria-label="Search prices" type="search" placeholder="Search models or providers" value={search}
      onChange={event => setSearch(event.currentTarget.value)}/>
    {error && <SettingsWarning message="Prices are unavailable."/>}
    <LoadingStatus active={loading}>Loading model prices</LoadingStatus>
    <div className="symphonai-settings-table-frame" aria-busy={loading}>
      {error || (!rows && offline) ? null
        : rows && !visible?.length ? <p role="status">{rows.length ? 'No matching models.' : 'No models for configured API keys.'}</p>
        : <table className="symphonai-settings-table"><thead><tr>{columns.map(([key, label]) =>
          <th scope="col" key={key} aria-sort={sort.key === key ? sort.descending ? 'descending' : 'ascending' : undefined}>
            <Button size="sm" disabled={loading} onClick={() => setSort({ key, descending: sort.key === key && !sort.descending })}>{label}
              {sort.key === key && <span aria-hidden="true">{sort.descending ? ' ↓' : ' ↑'}</span>}</Button></th>)}</tr></thead>
          {loading ? <SkeletonRows count={8} widths={['80%', '72%', '64%', '64%', '64%', '64%']}/> :
          <tbody>{visible?.map(row => <tr key={JSON.stringify([row.provider, row.model, row.tier])}>
            {columns.map(([key]) => {
              const value = cell(row, key)
              return <td key={key}>{typeof value === 'number' ? '$' + number.format(value) : value ?? '—'}</td>
            })}
          </tr>)}</tbody>}</table>}
    </div>
  </Modal>
}
