import { CodeBlock } from '@deepseek-ai/dsh-client-ui-primitives'
import { InlineWarning } from './inline-warning.js'
import type { ReactNode } from 'react'
import type { Entry } from '../work.js'

type Check = { passed: boolean } & (
  { command: string; exit_code: number | null; output: string; timed_out?: boolean; aborted?: boolean } | { evidence: string }
)

export function CheckRows({ checks }: { checks: Check[] }) {
  const system = checks.filter(check => 'command' in check)
  const claimed = checks.filter(check => 'evidence' in check)
  const mark = (passed: boolean) => <span aria-label={passed ? 'Passed' : 'Failed'}>{passed ? '✓' : '✗'}</span>
  return <>
    {!!system.length && <section><h4>Run by the system</h4><ul>{system.map((check, index) => <li key={index}><details>
      <summary title={check.timed_out ? 'Timeout' : check.aborted ? 'Cancelled' : `Exit code ${check.exit_code ?? 'unavailable'}`}>
        {mark(check.passed)} {check.command}
      </summary>
      <CodeBlock code={check.output} showHeader={false} copyLabel="Copy" copiedLabel="Copied"/>
    </details></li>)}</ul></section>}
    {!!claimed.length && <section><h4>Claimed by the agent</h4><ul>{claimed.map((check, index) => <li key={index}>
      {mark(check.passed)} {check.evidence}
    </li>)}</ul></section>}
  </>
}

export function FindingRows({ findings, spec }: {
  findings: NonNullable<Entry['findings']>; spec(id: string): ReactNode
}) {
  if (!findings.length) return <p>No findings.</p>
  return <ul>{[...findings].sort((a, b) => Number(b.severity === 'must_fix') - Number(a.severity === 'must_fix')).map((finding, index) => <li key={index}>
    <h4 className="symphonai-split-line"><span>{finding.severity === 'must_fix' ? 'Must fix' : 'Suggestion'}</span>{spec(finding.spec_id)}</h4>
    <p>{finding.finding}</p>
    <p>{finding.evidence}</p>
  </li>)}</ul>
}

export function DraftHeading({ id, draft, decision }: {
  id: string; draft: NonNullable<Entry['plan']>['drafts'][number]; decision?: NonNullable<Entry['plan']>['decision']
}) {
  return <h4 className="symphonai-work-columns">
    <strong>{id}</strong>
    <span>{draft.description}</span>
    <span>{draft.sent_as ? `Sent as ${draft.sent_as}` : decision?.state === 'cancelled' ? 'Cancelled'
      : decision?.state === 'approved' ? 'Approved, not sent' : 'Waiting for approval'}</span>
  </h4>
}

export function WorkEntry(props: { entry: Entry; waiting: boolean }) {
  const entry = props.entry
  return <section id={`symphonai-${entry.spec_id ?? entry.question_id ?? entry.review_id ?? entry.plan_id ?? entry.id}`}>
    <WorkEntryBody {...props} />
  </section>
}

function WorkEntryBody({ entry, waiting }: { entry: Entry; waiting: boolean }) {
  if (entry.planning) return <article className="symphonai-work-entry">
    <h3><strong>{entry.plan_id ?? 'Planning request'}</strong>{entry.follows ? ` Follow-up to ${entry.follows}` : ''}<InlineWarning message={entry.error}/></h3>
    <h4>Goal</h4><p>{entry.planning.goal}</p>
    {entry.planning.context ? <><h4>Context</h4><p>{entry.planning.context}</p></> : null}
    {entry.notes?.map(note => <div key={note.id}><h4>Note</h4><p>{note.text}<InlineWarning message={note.error}/></p></div>)}
    {entry.plan ? <section aria-label="Plan"><h4>Summary</h4><p>{entry.plan.summary}</p>
      {entry.plan.outcome ? <><h4>Outcome</h4><p>{entry.plan.outcome}</p></> : null}
      {entry.plan.verification ? <><h4>How it will be checked</h4><p>{entry.plan.verification}</p></> : null}
      {entry.plan.assumptions?.length ? <><h4>Assumptions</h4><ul>{entry.plan.assumptions.map((value,index)=><li key={index}>{value}</li>)}</ul></> : null}
      {entry.plan.shared ? <><h4>Shared ({entry.plan_id})</h4><p>{entry.plan.shared}</p></> : null}
      <p role="status">{entry.plan.decision?.state === 'approved' ? 'Approved'
        : entry.plan.decision?.state === 'cancelled' ? 'Cancelled'
        : entry.plan.decision?.state === 'revise'
          ? 'Keep planning'
          : 'Waiting for approval'}</p>
      {entry.plan.decision?.note && <p>{entry.plan.decision.note}</p>}
      <ol>{entry.plan.drafts.map((draft, index) => <li key={index}>
        <DraftHeading id={`${entry.plan_id}.${index + 1}`} draft={draft} decision={entry.plan?.decision}/>
        <p>Goal: {draft.goal}</p><p>Edit only: {draft.edit}</p>
        {draft.do_not_touch ? <p>Do not touch: {draft.do_not_touch}</p> : null}
        <p>{draft.after?.length ? `After: ${draft.after.map(number => `${entry.plan_id}.${number}`).join(', ')}` : 'Independent; may run alongside other ready drafts.'}</p>
        {draft.context ? <p>Context: {draft.context}</p> : null}{draft.contract ? <p>Contract: {draft.contract}</p> : null}
        <h4>Acceptance criteria</h4><ol>{draft.acceptance_criteria.map((criterion, number) => <li key={number}>{criterion}</li>)}</ol>
        <h4>Checks</h4>{draft.checks?.length ? <ol>{draft.checks.map((check, number) => <li key={number}>{check}</li>)}</ol> : <p>{draft.no_checks ?? 'No checks'}</p>}
        {draft.cwd ? <p>Directory: {draft.cwd}</p> : null}
      </li>)}</ol>
    </section> : entry.unformatted ? <><h4>Unformatted plan</h4><p>{entry.unformatted}</p></> : <p role="status">{waiting && !entry.error ? 'Waiting for plan' : 'No plan was submitted.'}</p>}
    {entry.stop_reason && entry.stop_reason !== 'completed' ? <p role="status">Agent stopped: {entry.stop_reason}</p> : null}
  </article>
  if (entry.review) return <article className="symphonai-work-entry">
    <h3><strong>{entry.review_id ?? 'Review'}</strong> Round {entry.review.round} of 2<InlineWarning message={entry.error}/></h3>
    <h4>Specs</h4><p>{entry.review.spec_ids.join(', ')}</p>
    {entry.review.context ? <><h4>Context</h4><p>{entry.review.context}</p></> : null}
    {entry.notes?.map(note => <div key={note.id}><h4>Note</h4><p>{note.text}<InlineWarning message={note.error}/></p></div>)}
    {entry.cap_notice ? <p role="status">Review cap reached. Remaining must-fix findings go to the person.</p> : null}
    {entry.findings !== undefined ? <FindingRows findings={entry.findings}
      spec={id => <a href={`#symphonai-${id}`}>{id}</a>}/> : entry.unformatted ? <><h4>Unformatted review</h4><p>{entry.unformatted}</p></> : <p role="status">{waiting && !entry.error ? 'Waiting for review' : 'No review was submitted.'}</p>}
    {entry.stop_reason && entry.stop_reason !== 'completed' ? <p role="status">Agent stopped: {entry.stop_reason}</p> : null}
  </article>
  if (entry.question) return <article className="symphonai-work-entry">
    <h3><strong>{entry.question_id ?? 'Question'}</strong>{entry.follows ? ` Follow-up to ${entry.follows}` : ''}<InlineWarning message={entry.error}/></h3>
    <h4>Question</h4><p>{entry.question.question}</p>
    {entry.question.context ? <><h4>Context</h4><p>{entry.question.context}</p></> : null}
    {entry.notes?.map(note => <div key={note.id}><h4>Note</h4><p>{note.text}<InlineWarning message={note.error}/></p></div>)}
    {entry.stop_reason && entry.stop_reason !== 'completed' ? <p role="status">Agent stopped: {entry.stop_reason}</p> : null}
    {entry.answer ? <section aria-label="Answer"><h4>Answer</h4><p>{entry.answer.answer}</p>
      {entry.answer.references?.length ? <><h4>References</h4><ul>{entry.answer.references.map((reference, index) => <li key={index}>{reference}</li>)}</ul></> : null}
    </section> : entry.unformatted ? <><h4>Unformatted answer</h4><p>{entry.unformatted}</p></> : <p role="status">{waiting && !entry.error ? 'Waiting for answer' : 'No answer was submitted.'}</p>}
  </article>
  const show = (field: string) => !entry.own_fields || entry.own_fields.includes(field)
  return <article className="symphonai-work-entry">
    <h3 className="symphonai-split-line"><span>{entry.spec_id && <><strong>{entry.spec_id}</strong>{' '}</>}
      {entry.spec?.description ?? 'Follow-up'}<InlineWarning message={entry.error}/></span>
      {entry.stopped && <span>Stopped</span>}</h3>
    {entry.follows ? <p><a href={`#symphonai-${entry.follows}`}>Parent {entry.follows}</a></p> : null}
    {entry.request !== undefined && (!entry.follows || entry.request_changed) ? <><h4>Request</h4><blockquote><p>{entry.request}</p></blockquote></> : null}
    {entry.spec ? <>
      <h4>Goal</h4><p>{entry.spec.goal}</p>
      {show('edit') || show('do_not_touch') ? <><h4>Scope</h4>{'edit' in entry.spec ? <>{show('edit') ? <p>Edit only: {entry.spec.edit}</p> : null}{show('do_not_touch') && entry.spec.do_not_touch ? <p>Do not touch: {entry.spec.do_not_touch}</p> : null}</> : <p>{entry.spec.scope}</p>}</> : null}
      {show('context') && entry.spec.context ? <><h4>Context</h4><p>{entry.spec.context}</p></> : null}
      {show('contract') && entry.spec.contract ? <><h4>Contract</h4><p>{entry.spec.contract}</p></> : null}
      <h4>Acceptance criteria</h4>{Array.isArray(entry.spec.acceptance_criteria) ? <ol>{entry.spec.acceptance_criteria.map((criterion, index) => <li key={index}>{criterion}</li>)}</ol> : <p>{entry.spec.acceptance_criteria}</p>}
      {'edit' in entry.spec ? entry.spec.checks?.length ? <><h4>Checks</h4><ol>{entry.spec.checks.map((check, index) => <li key={index}>{check}</li>)}</ol></> : entry.spec.no_checks ? <><h4>Checks</h4><p>{entry.spec.no_checks}</p></> : null
        : entry.spec.validation ? <><h4>Validation</h4><p>{entry.spec.validation}</p></> : null}
      {show('cwd') && entry.spec.cwd ? <p>Directory: {entry.spec.cwd}</p> : null}</> : <p>{entry.follow_up}</p>}
    {entry.notes?.length ? <section aria-label="Notes"><h4>Notes</h4>{entry.notes.map(note => <div key={note.id}><p>{note.text}<InlineWarning message={note.error}/></p></div>)}</section> : null}
    {entry.stop_reason && entry.stop_reason !== 'completed' ? <p role="status">Agent stopped: {entry.stop_reason}</p> : null}
    {entry.report ? <section aria-label="Report"><h3>Report</h3><h4>Outcome</h4><p>{entry.report.outcome ?? 'completed'}</p>
      {'criteria' in entry.report ? <>
        <h4>Acceptance criteria</h4><ol>{entry.report.criteria.map(item => <li key={item.number} value={item.number}><span aria-label={item.met ? 'Met' : 'Not met'}>{item.met ? '✓' : '✗'}</span> {item.evidence}</li>)}</ol>
        {entry.report.checks?.length ? <>
          <h4>Checks</h4>
          <CheckRows checks={entry.report.checks}/>
        </> : <p>{entry.spec && 'no_checks' in entry.spec && entry.spec.no_checks ? entry.spec.no_checks : 'No checks'}</p>}
      </> : null}
      <h4>Summary</h4><p>{entry.report.summary}</p>
      <h4>Changed files</h4>{entry.report.changed_files.length ? <ul>{entry.report.changed_files.map((file, index) => <li key={index}>{file}</li>)}</ul> : <p>None.</p>}
      {'validation' in entry.report ? <><h4>Validation</h4><p>{entry.report.validation}</p><h4>Acceptance criteria</h4><p>{entry.report.acceptance_criteria}</p></> : null}
      {entry.report.risks_and_notes ? <><h4>Risks and notes</h4><p>{entry.report.risks_and_notes}</p></> : null}
    </section> : entry.unformatted ? <section><h3>Unformatted report</h3><p>{entry.unformatted}</p></section>
      : <p role="status">{waiting && !entry.error ? 'Waiting for report' : 'No report was submitted.'}</p>}
  </article>
}

