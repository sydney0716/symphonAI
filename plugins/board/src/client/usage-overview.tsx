import { useEffect, useState } from 'react'
import { Button, HoverCard, HoverCardGroup, IconChevronDownOutlineRegular, IconChevronRightOutlineRegular, SegmentedControl, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ComputerUsageOverview, UsageOverview, UsageRow } from '../../../../apps/shell/src/computer-contract.js'
import { LoadingStatus, Skeleton, SkeletonRows } from './skeleton.js'
import { computerBridge } from './computers.js'
import { providerGroup, providerName } from './provider-keys.js'

const ranges = [
  { value: '7', label: '7 days' },
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
] as const
type Range = typeof ranges[number]['value']
type Amount = { tokens: number; cost: number | null; unknown: boolean }
const tokenFormat = new Intl.NumberFormat()
const compactTokens = new Intl.NumberFormat(undefined, { notation: 'compact', maximumSignificantDigits: 3 })
const moneyFormat = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD' })
const dateFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' })
const showDate = (day: string) => dateFormat.format(new Date(day))
const showProvider = (id: string) => providerName(id, undefined, id)
const costHint = 'What this use would cost at API prices. Plan use is not billed this way.'
const empty = (): Amount => ({ tokens: 0, cost: null, unknown: false })

function sum(value: Amount, row: UsageRow) {
  value.tokens += row.inputTokens + row.outputTokens + row.cacheReadTokens + row.cacheWriteTokens
  if (row.cost !== null) value.cost = (value.cost ?? 0) + row.cost
  value.unknown ||= row.unknown
}

function cost(value: Amount) {
  if (value.cost === null && value.unknown) return 'Price unknown'
  const amount = value.cost ?? 0
  return amount > 0 && amount < 0.01 ? '<$0.01' : moneyFormat.format(amount)
}

function TokenCount({ count }: { count: number }) {
  return <Tooltip label={tokenFormat.format(count) + ' tokens'}><span tabIndex={0}>{compactTokens.format(count)}</span></Tooltip>
}

const highestCost = (a: [string, Amount], b: [string, Amount]) =>
  (b[1].cost ?? -1) - (a[1].cost ?? -1) || a[0].localeCompare(b[0])

const usageColumns = ['Provider', 'Tokens', 'Cost']

function UsageFigures({ reports }: { reports: UsageOverview[] }) {
  const [expanded, setExpanded] = useState(() => new Set<string>())
  const rows = reports.flatMap(report => report.rows)
  const days = reports[0]?.days ?? []
  if (!rows.length || !days.length) return <p>No usage yet</p>

  const total = empty()
  const today = empty()
  const providers = new Map<string, Amount & { models: Map<string, Amount> }>()
  const daily = new Map(days.map(day => [day, new Map<string, Amount>()]))
  for (const row of rows) {
    const bySource = daily.get(row.day)
    if (!bySource) continue
    const id = providerGroup(row.source)
    const provider = providers.get(id) ?? { ...empty(), models: new Map<string, Amount>() }
    const model = provider.models.get(row.model) ?? empty()
    const day = bySource.get(id) ?? empty()
    for (const value of [total, provider, model, day]) sum(value, row)
    if (row.day === days.at(-1)) sum(today, row)
    providers.set(id, provider)
    provider.models.set(row.model, model)
    bySource.set(id, day)
  }
  const ids = [...providers.keys()].sort()
  const maximum = Math.max(...[...daily.values()].map(bySource =>
    [...bySource.values()].reduce((amount, value) => amount + (value.cost ?? 0), 0))) || 1
  const color = (index: number) => 'symphonai-usage-color-' + index % 3 + (index % 6 >= 3 ? ' symphonai-usage-pattern' : '')
  return <>
    <dl className="symphonai-usage-figures">
      <div><dt><Tooltip label={costHint}><span tabIndex={0}>Cost</span></Tooltip></dt><dd>{cost(total)}</dd></div>
      <div><dt>Tokens</dt><dd><TokenCount count={total.tokens}/></dd></div>
      <div><dt><Tooltip label={tokenFormat.format(today.tokens) + ' tokens'}><span tabIndex={0}>Today</span></Tooltip></dt><dd>{cost(today)}</dd></div>
    </dl>
    <div role="group" aria-label="Daily cost by provider">
      <HoverCardGroup className="symphonai-usage-chart">
        {[...daily].map(([day, byProvider]) => {
          const date = showDate(day)
          const details = [...byProvider].sort(([a], [b]) => a.localeCompare(b)).map(([id, value]) =>
            ({ id, name: showProvider(id), tokens: compactTokens.format(value.tokens), cost: cost(value) }))
          const label = [date, ...(details.length
            ? details.map(value => value.name + ', ' + value.tokens + ' tokens, ' + value.cost)
            : ['0 tokens'])].join(', ')
          return <HoverCard key={day} inline grouped fitContent
            anchor={<span className="symphonai-usage-bar" tabIndex={0} role="img" aria-label={label}>
              {ids.map((id, index) => {
                const amount = byProvider.get(id)?.cost ?? 0
                return amount > 0 && <span key={id} className={color(index)} style={{ height: amount / maximum * 100 + '%' }}/>
              })}
            </span>}
            content={<table className="symphonai-usage-popup" aria-hidden="true">
              <caption>{date}</caption>
              <tbody>{details.length ? details.map(value => <tr key={value.id}>
                <th scope="row">{value.name}</th><td>{value.tokens}</td><td>{value.cost}</td>
              </tr>) : <tr><td colSpan={3}>0 tokens</td></tr>}</tbody>
            </table>}/>
        })}
      </HoverCardGroup>
    </div>
    <div className="symphonai-usage-dates"><span>{showDate(days[0])}</span><span>{showDate(days[days.length - 1])}</span></div>
    <ul className="symphonai-usage-legend">
      {ids.map((id, index) => <li key={id}><span className={color(index)}/>{showProvider(id)}</li>)}
    </ul>
    <div className="symphonai-settings-table-frame">
      <table className="symphonai-settings-table symphonai-usage-table" aria-label="Usage by provider">
        <thead><tr>{usageColumns.map(label => <th key={label} scope="col">{label}</th>)}</tr></thead>
        {[...providers].sort(highestCost).map(([id, provider]) => {
          const name = showProvider(id)
          const open = expanded.has(id)
          const Chevron = open ? IconChevronDownOutlineRegular : IconChevronRightOutlineRegular
          return <tbody key={id}>
            <tr>
              <th scope="row" className="symphonai-usage-provider-cell"><Button type="button" variant="ghost" size="sm" className="symphonai-usage-provider"
                aria-expanded={open} onClick={() => setExpanded(current => {
                  const next = new Set(current)
                  if (next.has(id)) next.delete(id)
                  else next.add(id)
                  return next
                })}><Chevron size={12} aria-hidden="true"/><span title={name}>{name}</span></Button></th>
              <td><TokenCount count={provider.tokens}/></td><td>{cost(provider)}</td>
            </tr>
            {open && [...provider.models].sort(highestCost).map(([name, model]) => <tr key={name} className="symphonai-usage-model-row">
              <th className="symphonai-usage-model" scope="row" title={name}>{name}</th>
              <td><TokenCount count={model.tokens}/></td><td>{cost(model)}</td>
            </tr>)}
          </tbody>
        })}
      </table>
    </div>
  </>
}

export function UsageOverviewSettings() {
  const [range, setRange] = useState<Range>('30')
  const [data, setData] = useState<ComputerUsageOverview>()
  const [loading, setLoading] = useState(true)
  useEffect(() => {
    const controller = new AbortController()
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    const bridge = computerBridge()
    const load = async () => {
      if (bridge?.usageOverview) return bridge.usageOverview(range, zone)
      const response = await fetch('/symphonai/usage-overview?' + new URLSearchParams({ days: range, zone }), { signal: controller.signal })
      if (!response.ok) throw new Error('Usage is unavailable.')
      return { reports: [await response.json() as UsageOverview] }
    }
    setLoading(true)
    void load().then(result => {
      if (!controller.signal.aborted) setData(result)
    }).catch(() => {}).finally(() => {
      if (!controller.signal.aborted) setLoading(false)
    })
    return () => controller.abort()
  }, [range])
  const pending = loading && !data
  return <div className="symphonai-settings">
    <LoadingStatus active={pending}>Loading usage</LoadingStatus>
    <section className="symphonai-usage-overview" aria-label="Usage and spend" aria-busy={loading}>
      <header className="symphonai-settings-heading">
        <h3>Usage and spend</h3>
        <SegmentedControl<Range> id="symphonai-usage-range" options={ranges} value={range} onChange={setRange} label="Usage range"/>
      </header>
      <div className="symphonai-usage-overview" role="tabpanel" id={'symphonai-usage-range-' + range + '-panel'}
        aria-labelledby={'symphonai-usage-range-' + range}>
        {data ? <UsageFigures reports={data.reports}/> : pending ? <>
          <dl className="symphonai-usage-figures">
            {['Cost', 'Tokens', 'Today'].map(label => <div key={label}>
              <dt>{label}</dt><dd><Skeleton width="64px"/></dd>
            </div>)}
          </dl>
          <div className="symphonai-usage-chart"><Skeleton height={144}/></div>
          <div className="symphonai-usage-dates"><Skeleton width="48px"/><Skeleton width="48px"/></div>
          <div className="symphonai-usage-legend"><Skeleton width="96px"/></div>
          <div className="symphonai-settings-table-frame">
            <table className="symphonai-settings-table symphonai-usage-table" aria-label="Usage by provider">
              <thead><tr>{usageColumns.map(label => <th key={label} scope="col">{label}</th>)}</tr></thead>
              <SkeletonRows count={3} widths={['48%', '48px', '64px']}/>
            </table>
          </div>
        </> : <p role="status">Usage unavailable</p>}
      </div>
    </section>
  </div>
}
