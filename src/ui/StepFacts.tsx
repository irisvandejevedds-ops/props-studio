// The read-only picture of one step: what it is, who is involved, what it connects to, and its extra details.
import { isOwnMetadata, type ProcessFile, type Step } from '../types'
import { Icon } from './icons'
import { LETTER_NAMES, LETTER_ORDER } from './Matrix'
import { LinkText } from './Register'

/** What the standard fields mean, and the extra details the starter processes use. */
export const FIELD_GUIDE: [string, string][] = [
  ['Kind', 'What sort of block it is: a task someone does, a decision, a document, or where the process starts or ends.'],
  ['Lane', 'The team or system the step sits with on the diagram.'],
  ['Time limit', 'How long the step is meant to take, when one has been agreed.'],
  ['What happens', 'The author’s description of the step.'],
  ['Notes', 'Open questions and remarks from whoever drew the step. They are not decisions.'],
  ['Who is involved', 'R Responsible does the work. A Accountable answers for it. C Consulted is asked first. I Informed is told afterwards.'],
  ['Comes from / Leads to', 'The steps that feed this one and the steps it hands over to, with the condition on the link when it has one.'],
  ['Details', 'Extra labelled facts kept with the step. Common ones are in the list below.'],
]

export const DETAIL_GUIDE: Record<string, { label: string; help: string }> = {
  basis: { label: 'Basis', help: 'Where the step came from. “deck” means the business manager’s overview names it. “assumed” means it was added as a likely step and still needs someone to confirm it.' },
  system: { label: 'Systems', help: 'The systems or data sources this step uses. “To list” means they have not been written down yet.' },
  subprocess: { label: 'Part of', help: 'Which of the detailed processes this step belongs to.' },
  ref: { label: 'Key', help: 'The short key of this block. Quote it to point at the block in writing.' },
}

const title = (k: string) => DETAIL_GUIDE[k]?.label ?? k.replace(/[_-]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase())
const show = (v: unknown) => (typeof v === 'string' ? v : Array.isArray(v) && v.every((x) => typeof x === 'string') ? v.join(', ') : JSON.stringify(v))

/** The callout that says what every field on a step means. */
export function FieldGuide({ keys }: { keys: string[] }) {
  return (
    <details className="guide">
      <summary><Icon name="help" size={14} /> What these fields mean</summary>
      <dl>
        {FIELD_GUIDE.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}
        {keys.map((k) => <div key={`m-${k}`}><dt>{title(k)}</dt><dd>{DETAIL_GUIDE[k]?.help ?? 'An extra detail added by the process author.'}</dd></div>)}
      </dl>
    </details>
  )
}

export function StepFacts(props: {
  file: ProcessFile
  step: Step
  roleNames: Map<string, string>
  processNames: Map<string, string>
  onPickStep(id: string): void
  onOpenProcess(id: string): void
}) {
  const { file, step } = props
  const lane = (s?: Step) => file.lanes?.find((l) => l.id === s?.lane)?.name
  const byId = new Map(file.nodes.map((n) => [n.id, n]))
  const ins = file.edges.filter((e) => e.target === step.id)
  const outs = file.edges.filter((e) => e.source === step.id)
  // the key is worth quoting; how the block is drawn, its frame and its route are the app's own business
  const meta = Object.entries(step.metadata ?? {}).filter(([k]) => k === 'ref' || !isOwnMetadata(k))
  // a document's Responsible is shown with the rest of its record, so it is not listed twice
  const isDoc = step.type === 'document'
  const people = LETTER_ORDER.filter((l) => !(isDoc && l === 'R')).map((l) => ({ l, names: (step.raci?.[l] ?? []).map((id) => props.roleNames.get(id) ?? id) })).filter((x) => x.names.length)
  const subprocess = step.subprocess?.process
  const names = (ids?: string[]) => (ids ?? []).map((id) => props.roleNames.get(id) ?? id).join(', ') || '—'
  const row = (e: (typeof ins)[number], other: string) => {
    const s = byId.get(other)
    return (
      <li key={e.id}>
        <button className="link" onClick={() => props.onPickStep(other)}>{s?.label || other}</button>
        {lane(s) && <span className="muted"> · {lane(s)}</span>}
        {(e.label || e.condition) && <span className="cond">{[e.label, e.condition].filter(Boolean).join(' · ')}</span>}
      </li>
    )
  }
  return (
    <div className="step-facts" aria-label="Step">
      <header>
        <h3>{step.label || 'Untitled step'}</h3>
        <p className="chips">
          <span className="chip kind">{step.type}</span>
          {lane(step) && <span className="chip">{lane(step)}</span>}
          {step.sla && <span className="chip">⏱ {step.sla}</span>}
        </p>
      </header>

      {(step.description || step.notes) && (
        <section>
          <h4>What happens</h4>
          {step.description && <p>{step.description}</p>}
          {step.notes && <p className="note"><b>Open question</b>{step.notes}</p>}
        </section>
      )}

      {isDoc && (
        <section>
          <h4>Record</h4>
          <dl className="fields">
            <div><dt>Responsible</dt><dd>{names(step.raci?.R)}</dd></div>
            <div><dt>Readers</dt><dd>{names(step.access?.readers)}</dd></div>
            <div><dt>Editors</dt><dd>{names(step.access?.editors)}</dd></div>
            <div><dt>{(step.attachments?.length ?? 0) > 1 ? 'Links' : 'Link'}</dt><dd>{step.attachments?.length ? step.attachments.map((a) => <div key={a.id}><LinkText url={a.url} title={a.title} /></div>) : '—'}</dd></div>
          </dl>
        </section>
      )}

      {people.length > 0 && (
        <section>
          <h4>Who is involved</h4>
          <dl className="fields">
            {people.map(({ l, names }) => <div key={l}><dt><span className={`l ${l}`}>{l}</span> {LETTER_NAMES[l]}</dt><dd>{names.join(', ')}</dd></div>)}
          </dl>
        </section>
      )}

      <section>
        <h4>Connects to</h4>
        <div className="flows">
          <div>
            <b>Comes from</b>
            {ins.length ? <ul>{ins.map((e) => row(e, e.source))}</ul> : <p className="muted">Nothing. {step.type === 'start' ? 'This is where the process starts.' : 'No step feeds this one yet.'}</p>}
          </div>
          <div>
            <b>Leads to</b>
            {outs.length ? <ul>{outs.map((e) => row(e, e.target))}</ul> : <p className="muted">Nothing. {step.type === 'end' ? 'This is where the process ends.' : 'It does not hand over to another step yet.'}</p>}
          </div>
        </div>
        {subprocess && (
          <p className="opens">
            {props.processNames.has(subprocess)
              ? <button className="btn small" onClick={() => props.onOpenProcess(subprocess)}><Icon name="external" size={14} /> Open the process “{props.processNames.get(subprocess)}”</button>
              : <span className="muted">This step stands for another process, which is not in this copy.</span>}
          </p>
        )}
      </section>

      {meta.length > 0 && (
        <section>
          <h4>Details</h4>
          <dl className="fields">
            {meta.map(([k, v]) => (
              <div key={k}>
                <dt title={DETAIL_GUIDE[k]?.help}>{title(k)}</dt>
                <dd>{k === 'basis' && typeof v === 'string' ? <span className={`basis ${v}`}>{v === 'assumed' ? 'assumed, to confirm' : v}</span> : show(v)}</dd>
              </div>
            ))}
          </dl>
        </section>
      )}

      <FieldGuide keys={meta.map(([k]) => k)} />
    </div>
  )
}
