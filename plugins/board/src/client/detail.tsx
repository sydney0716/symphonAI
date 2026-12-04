import { InlineWarning } from './inline-warning.js'
import { LoopCost } from './usage.js'
import type { LoopUsage } from '../usage.js'
import type { ReactNode } from 'react'
import type { Entry, Spec } from '../work.js'
import { CheckRows, FindingRows, WorkEntry } from './entry.js'
import { Changes } from './diff.js'
import { cardWarning, workStateColor } from './presentation.js'
import type { Card } from './lanes.js'

function Collapsed({ title, children }: { title: string; children: ReactNode }) {
  return children ? <details><summary>{title}</summary><p>{children}</p></details> : null
}

function SpecFields({ spec }: { spec: Spec }) {
  return <>
    <h4>Goal</h4><p>{spec.goal}</p>
    <h4>Scope</h4>
    {'edit' in spec ? <>
      <p>Edit only: {spec.edit}</p>
      {spec.do_not_touch && <p>Do not touch: {spec.do_not_touch}</p>}
    </> : <p>{spec.scope}</p>}
    <h4>Acceptance criteria</h4>
    {Array.isArray(spec.acceptance_criteria) ? <ol>{spec.acceptance_criteria.map((value, index) => <li key={index}>{value}</li>)}</ol> : <p>{spec.acceptance_criteria}</p>}
    {'edit' in spec && (spec.checks?.length || spec.no_checks) ? <>
      <h4>Checks</h4>
      {spec.checks?.length ? <ol>{spec.checks.map((check, index) => <li key={index}>{check}</li>)}</ol> : <p>{spec.no_checks}</p>}
    </> : null}
  </>
}

function Report({ report }: { report: NonNullable<Entry['report']> }) {
  return <section>
    <h4>Report</h4>
    {'criteria' in report && <ol>{report.criteria.map(item => <li key={item.number}>{item.met ? '✓' : '✗'} {item.evidence}</li>)}</ol>}
    {'checks' in report && report.checks && <CheckRows checks={report.checks}/>}
    {'validation' in report && <p>{report.validation}</p>}
    <p>{report.summary}</p>
    {report.risks_and_notes && <p>{report.risks_and_notes}</p>}
  </section>
}

export function CardDetail({ card, cards, session, open, back, conversation, actions, loopUsage, overviewFor }: {
  card: Card; loopUsage?: LoopUsage; cards: Card[]; session: string; open(id: string): void; back(): void; conversation?(id: string): void; actions?: ReactNode
  overviewFor(id: string): Card['overview']
}) {
  const { entry, loop, queue } = card
  const link = (id: string, title: ReactNode = id) => cards.some(card => card.id === id)
    ? <a href={`#symphonai-${id}`} onClick={event => { event.preventDefault(); open(id) }}>{title}</a>
    : <span>{title}</span>
  const plan = entry?.plan
  if (loop) {
    const title = `${card.id} ${card.title}`
    const label = `${title} (${card.state})`
    const specs = cards.filter(item => item.entry?.spec && item.entry.loop_id === loop.id)
    specs.sort((a,b) => Number(a.entry?.draft_id?.split('.')[1] ?? Infinity) - Number(b.entry?.draft_id?.split('.')[1] ?? Infinity))
    return <article className="symphonai-work-entry" id={`symphonai-${card.id}`}>
      <button onClick={back}>← Back</button>
      <h3 title={label} aria-label={label} style={{ color: workStateColor(card.state) }}>{title}</h3>
      {!!specs.length && <><h4>Specs</h4><ul>{specs.map(item => {
        const state = overviewFor(item.id) ?? 'Planned'
        const label = `${item.id} ${item.title} (${state})`
        return <li key={item.id}><a href={`#symphonai-${item.id}`} title={label} aria-label={label}
          style={{ color: workStateColor(state) }} onClick={event => { event.preventDefault(); open(item.id) }}>
          <strong>{item.id}</strong> {item.title}
        </a></li>
      })}</ul></>}
      {!loop.merged && (loop.state === 'kept' && !loop.left ? actions : <div className="symphonai-decisions">
        <button type="button" disabled>Merge</button><button type="button" disabled>Leave on branch</button>
      </div>)}
      {loopUsage && <LoopCost loop={loopUsage}/>}
    </article>
  }
  return <article className="symphonai-work-entry" id={`symphonai-${card.id}`}>
    <button onClick={back}>← Back</button>
    <h3 className="symphonai-split-line"><span><strong>{card.id}</strong> {card.title}<InlineWarning message={cardWarning(card)}/></span>
      <span style={{ color: workStateColor(card.state) }} title={[card.status, queue && queue.state !== 'blocked' && queue.reason].filter(Boolean).join('\n')}>{card.state}</span>
    </h3>
    {card.owner && conversation && <button onClick={() => conversation(card.owner!)}>Open conversation</button>}
    {actions}
    {entry?.follows && <p>Parent {link(entry.follows)}</p>}
    {entry?.spec && <>
      {entry.request && <><h4>Request</h4><blockquote>{entry.request}</blockquote></>}
      <SpecFields spec={entry.spec}/>
      {!queue && entry.report && <><Report report={entry.report}/><Changes key={entry.id} session={session} item={entry.id}/></>}
      {!queue && cards.some(item => item.entry?.follows === card.id) && <><h4>Follow-ups</h4><ul>{cards.filter(item => item.entry?.follows === card.id).map(item => <li key={item.id}>{link(item.id, <><strong>{item.id}</strong> {item.title}</>)}</li>)}</ul></>}
      <Collapsed title="Context">{entry.spec.context}</Collapsed>
      <Collapsed title="Contract">{entry.spec.contract}</Collapsed>
    </>}
    {entry?.question && <>
      <p>{entry.question.question}</p>
      <Collapsed title="Context">{entry.question.context}</Collapsed>
      {entry.answer && <><h4>Answer</h4><p>{entry.answer.answer}</p>{entry.answer.references?.map((ref,index) => <p key={index}>{ref}</p>)}</>}
    </>}
    {entry?.review && <>
      <h4>Specs reviewed</h4><ul>{entry.review.spec_ids.map(id => <li key={id}>{link(id)}</li>)}</ul>
      {entry.findings && <FindingRows findings={entry.findings} spec={link}/>}
    </>}
    {plan && <>
      {plan.outcome && <p>{plan.outcome}</p>}
      {plan.verification && <p><strong>How it will be checked:</strong> {plan.verification}</p>}
      {!!plan.assumptions?.length && <p><strong>Assumptions:</strong> {plan.assumptions.join('; ')}</p>}
      {plan.decision && <><p>{plan.decision.state === 'revise' ? 'Keep planning' : plan.decision.state === 'approved' ? 'Approved' : 'Cancelled'}</p>
        {plan.decision.note && <p>{plan.decision.note}</p>}</>}
      <h4>Steps</h4>
      {plan.drafts.map((draft,index) => <section key={index}>
        <h4 className="symphonai-work-columns">
          <strong>{entry.plan_id}.{index + 1}</strong>
          <span>{draft.description}</span>
          <span>{draft.after?.length ? 'After ' + draft.after.map(number => `${entry.plan_id}.${number}`).join(', ') : 'Independent'}</span>
        </h4>
        {draft.sent_as && <p>{link(draft.sent_as, 'Open ' + draft.sent_as)}</p>}
        <details><summary>{draft.description}</summary><SpecFields spec={draft}/><p>{draft.context}</p><p>{draft.contract}</p>{draft.cwd && <p>{draft.cwd}</p>}</details>
      </section>)}
    </>}
    {entry && !entry.spec && !entry.question && !entry.review && !entry.plan && <WorkEntry entry={entry} waiting={card.lane === 'Running'}/>}
  </article>
}
