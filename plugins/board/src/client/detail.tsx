import { CodeBlock } from '@deepseek-ai/dsh-client-ui-primitives'
import { InlineWarning } from './inline-warning.js'
import { LoopCost } from './usage.js'
import type { LoopUsage } from '../usage.js'
import type { ReactNode } from 'react'
import type { Entry, Spec } from '../work.js'
import { WorkEntry } from './entry.js'
import { Changes } from './diff.js'
import { cardWarning } from './presentation.js'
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
    {'checks' in report && report.checks?.map(check => 'source' in check
      ? <details key={check.number}><summary title={`Exit code · ${check.exit_code ?? '—'}`}>{check.passed ? '✓' : '✗'} {check.command} · run by the system</summary><CodeBlock code={check.output} showHeader={false} copyLabel="Copy" copiedLabel="Copied"/></details>
      : <p key={check.number}>{check.passed ? '✓' : '✗'} {check.evidence} · agent-claimed</p>)}
    {'validation' in report && <p>{report.validation}</p>}
    <p>{report.summary}</p>
    {report.risks_and_notes && <p>{report.risks_and_notes}</p>}
  </section>
}

export function CardDetail({ card, cards, session, open, back, conversation, actions, loopUsage }: {
  card: Card; loopUsage?: LoopUsage; cards: Card[]; session: string; open(id: string): void; back(): void; conversation?(id: string): void; actions?: ReactNode
}) {
  const { entry, loop, queue } = card
  const link = (id: string, title = id) => cards.some(card => card.id === id)
    ? <a href={`#symphonai-${id}`} onClick={event => { event.preventDefault(); open(id) }}>{title}</a>
    : <span>{title}</span>
  const plan = entry?.plan
  const loopSpecs = cards.filter(item => !item.queue && item.entry?.spec && item.entry.loop_id === loop?.id)
  loopSpecs.sort((a,b) => Number(a.entry?.draft_id?.split('.')[1] ?? Infinity) - Number(b.entry?.draft_id?.split('.')[1] ?? Infinity))
  return <article className="symphonai-work-entry" id={`symphonai-${card.id}`}>
    <button onClick={back}>← Back</button>
    <h3>{card.id} · {card.title}<InlineWarning message={cardWarning(card)}/>
      {' '}<span title={[card.status, queue && queue.state !== 'blocked' && queue.reason].filter(Boolean).join(' · ')}>· {card.state}</span></h3>
    {card.owner && conversation && <button onClick={() => conversation(card.owner!)}>Open conversation</button>}
    {actions}
    {entry?.follows && <p>Parent {link(entry.follows)}</p>}
    {entry?.spec && <>
      {entry.request && <><h4>Request</h4><blockquote>{entry.request}</blockquote></>}
      <SpecFields spec={entry.spec}/>
      {!queue && entry.report && <><Report report={entry.report}/><Changes key={entry.id} session={session} item={entry.id}/></>}
      {!queue && cards.some(item => item.entry?.follows === card.id) && <><h4>Follow-ups</h4><ul>{cards.filter(item => item.entry?.follows === card.id).map(item => <li key={item.id}>{link(item.id, item.id + ' · ' + item.title)}</li>)}</ul></>}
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
      {[...entry.findings ?? []].sort((a,b) => Number(b.severity === 'must_fix') - Number(a.severity === 'must_fix')).map((finding,index) =>
        <section key={index}><h4>{finding.severity === 'must_fix' ? 'Must fix' : 'Suggestion'} · {link(finding.spec_id)}</h4><p>{finding.finding}</p><p>{finding.evidence}</p></section>)}
      {entry.findings?.length === 0 && <p>No findings.</p>}
    </>}
    {plan && <>
      {plan.outcome && <p>{plan.outcome}</p>}
      <h4>Steps</h4><ol>{plan.drafts.map((draft,index) => <li key={index}>{draft.description}{draft.after?.length ? ' (after ' + draft.after.join(', ') + ')' : ''}</li>)}</ol>
      {plan.verification && <p><strong>How it will be checked:</strong> {plan.verification}</p>}
      {!!plan.assumptions?.length && <p><strong>Assumptions:</strong> {plan.assumptions.join('; ')}</p>}
      {plan.decision && <p>{plan.decision.state}{plan.decision.note && ' · ' + plan.decision.note}</p>}
      {plan.drafts.map((draft,index) => <section key={index}>
        {draft.sent_as && <p>{link(draft.sent_as, 'Sent as ' + draft.sent_as)}</p>}
        <details><summary>{draft.description}</summary><SpecFields spec={draft}/><p>{draft.context}</p><p>{draft.contract}</p>{draft.cwd && <p>{draft.cwd}</p>}</details>
      </section>)}
    </>}
    {loopUsage && <LoopCost loop={loopUsage}/>}
    {loop && <>
      <p>Base commit {loop.base}</p>
      {!!loopSpecs.length && <><h4>Specs</h4><ul>{loopSpecs.map(item => <li key={item.id}>{link(item.id, item.id + ' · ' + item.title)}{' '}<span title={item.status}>· {item.state}</span><InlineWarning message={item.entry?.error}/></li>)}</ul></>}
      {loop.final_checks?.map((check,index) => <details key={index}><summary title={`Exit code · ${check.exit_code ?? '—'}`}>{check.passed ? '✓' : '✗'} {check.command}</summary><CodeBlock code={check.output} showHeader={false} copyLabel="Copy" copiedLabel="Copied"/></details>)}
      {loop.merged && <p>Merged into {loop.merged.into} · {loop.merged.commit}{loop.merged.branch_deleted && ' · branch removed'}</p>}
      <Changes key={loop.id} session={session} item={loop.id}/>
    </>}
    {entry && !entry.spec && !entry.question && !entry.review && !entry.plan && <WorkEntry entry={entry} waiting={card.lane === 'Running'}/>}
  </article>
}
