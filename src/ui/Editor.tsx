// Details of the selected step or link.
import { useEffect, useMemo, useRef, useState } from 'react'
import { STEP_TYPES, addLink, changeLane, changeLanes, deleteLink, lettersFor, reverseLink, setVia, setLetterOn, setStepType, toggleLetter, ungroup, updateLink, updateStep, type Link, type ProcessFile, type Step } from '../model'
import { isOwnMetadata } from '../types'
import type { Issue } from '../validate'
import type { Selection } from './Canvas'
import { CommentThread } from './Comments'
import { Icon } from './icons'
import { LETTER_NAMES, LETTER_ORDER } from './Matrix'
import { plural } from './kit'
import { AccessEditor, FilesEditor, HandoffsEditor, SubprocessEditor, type CatalogApi } from './StepLinks'
import { FieldGuide } from './StepFacts'
import { StylePicker } from './Style'

interface Common {
  file: ProcessFile
  onEdit(fn: (f: ProcessFile) => ProcessFile, key?: string): void
  onSelect(sel: Selection): void
}

const TYPE_LABEL: Record<string, string> = { task: 'Task', decision: 'Decision', start: 'Start', end: 'End', document: 'Document', process: 'Process' }
const stepName = (file: ProcessFile, id: string) => file.nodes.find((n) => n.id === id)?.label || id
const laneIn = (file: ProcessFile, id: string) => file.lanes?.find((l) => l.id === file.nodes.find((n) => n.id === id)?.lane)?.name

interface Focus {
  /** "step:id" or "link:id" when the cursor should go to that item's name field */
  focusReq: string | null
  onFocused(): void
  /** Enter or Escape in a name field: hand the keyboard back to the diagram */
  onLeave(sel: NonNullable<Selection>): void
}

export function Editor(props: Common & Focus & {
  selection: Selection
  issues: Issue[]
  onDelete(sel: NonNullable<Selection>): void
  onDuplicate(id: string): void
  onAddAfter(id: string): void
  onSetup(): void
  cat: CatalogApi
  onSelectMembers(id: string): void
}) {
  const { file, selection } = props
  if (selection?.kind === 'step') {
    const step = file.nodes.find((n) => n.id === selection.id)
    if (step) return <StepEditor {...props} step={step} />
  }
  if (selection?.kind === 'link') {
    const link = file.edges.find((e) => e.id === selection.id)
    if (link) return <LinkEditor {...props} link={link} />
  }
  return (
    <div className="empty">
      <p><b>Nothing is selected.</b></p>
      <p>Click a step or a link on the diagram to see its details here.</p>
      <ul className="tips">
        <li><kbd>N</kbd> adds a step after the selected one</li>
        <li><kbd>Enter</kbd> edits the selected step</li>
        <li>Double-click empty space to add a step there</li>
        <li>Drag from a dot on the edge of a step to another step to link them</li>
        <li>Let go over empty space to link to a new step</li>
      </ul>
    </div>
  )
}

/** Several steps selected together: what can be done to all of them. */
export function GroupEditor(props: {
  file: ProcessFile
  ids: string[]
  onEdit(fn: (f: ProcessFile) => ProcessFile, key?: string): void
  onPick(id: string): void
  onDelete(): void
  onClear(): void
  onGroupThem(): void
}) {
  const { file } = props
  const steps = props.ids.map((id) => file.nodes.find((n) => n.id === id)).filter((s): s is Step => !!s)
  const laneName = (s: Step) => file.lanes?.find((l) => l.id === s.lane)?.name
  const eligible = steps.filter((s) => s.type !== 'start' && s.type !== 'end')
  const shared = steps.every((s) => s.lane === steps[0]?.lane) ? steps[0]?.lane ?? '' : '__mixed'
  // Undo can remove all of them for one render, before the selection is cleared
  if (!steps.length) return null
  return (
    <div className="editor group" aria-label="Selected steps">
      <div className="editor-head">
        <b>{plural(steps.length, 'step')} selected</b>
        <span className="spacer" />
        <button className="btn small" onClick={props.onClear}>Deselect</button>
        <button className="icon-btn danger" title={`Delete these ${steps.length} steps (Delete)`} aria-label={`Delete ${steps.length} steps`} onClick={props.onDelete}><Icon name="trash" /></button>
      </div>
      <div className="row-actions">
        <button className="btn small" title="Draw a frame round them (Ctrl+G)" onClick={props.onGroupThem}>Group them</button>
      </div>
      <StylePicker file={file} steps={steps} onEdit={props.onEdit} />
      <ul className="group-list" aria-label="Selected steps">
        {steps.map((s) => (
          <li key={s.id}>
            <button className="link" onClick={() => props.onPick(s.id)} title="Work on this step alone">{s.label || 'Untitled step'}</button>
            {laneName(s) && <span className="muted"> · {laneName(s)}</span>}
          </li>
        ))}
      </ul>
      {!!file.lanes?.length && (
        <label className="field">
          <span>Move them all to lane</span>
          <select id="f-group-lane" value={shared} onChange={(e) => e.target.value !== '__mixed' && props.onEdit((f) => changeLanes(f, props.ids, e.target.value || undefined))}>
            {shared === '__mixed' && <option value="__mixed" disabled>Several lanes</option>}
            {file.lanes.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
            <option value="">No lane</option>
          </select>
        </label>
      )}
      {eligible.length > 0 && (
        <fieldset>
          <legend>Who is involved, on all of them</legend>
          {file.roles.length === 0 && <p className="hint">There are no roles yet.</p>}
          {file.roles.map((r) => (
            <div className="raci-row" key={r.id}>
              <span className="role-name">{r.name}</span>
              <span className="letters" role="group" aria-label={r.name}>
                {LETTER_ORDER.map((l) => {
                  const count = eligible.filter((s) => lettersFor(s, r.id).includes(l)).length
                  const all = count === eligible.length
                  return (
                    <button
                      key={l}
                      className={`toggle ${l}`}
                      aria-pressed={all ? true : count ? 'mixed' : false}
                      aria-label={`${r.name} ${LETTER_NAMES[l]}`}
                      title={count && !all ? `${LETTER_NAMES[l]} on ${count} of ${eligible.length}. Click to set it on all.` : `${LETTER_NAMES[l]}, on all of them or none`}
                      onClick={() => props.onEdit((f) => setLetterOn(f, props.ids, r.id, l, !all), `group-raci:${r.id}:${l}`)}
                    >{l}</button>
                  )
                })}
              </span>
            </div>
          ))}
          {eligible.length < steps.length && <p className="hint">Start and end steps are left out.</p>}
        </fieldset>
      )}
      <p className="hint">Drag any of them to move them all together. Shift-click a step to add it or take it out. Esc to deselect.</p>
    </div>
  )
}

function StepEditor(props: Common & Focus & {
  step: Step
  issues: Issue[]
  onDelete(sel: NonNullable<Selection>): void
  onDuplicate(id: string): void
  onAddAfter(id: string): void
  onSetup(): void
  cat: CatalogApi
  onSelectMembers(id: string): void
}) {
  const { file, step } = props
  const name = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (props.focusReq === `step:${step.id}`) {
      name.current?.focus()
      name.current?.select()
      props.onFocused()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.focusReq, step.id])

  const change = (f: (s: Step) => Step, key?: string) => props.onEdit((file) => updateStep(file, step.id, f), key && `${step.id}:${key}`)
  const text = (key: 'description' | 'sla' | 'notes', value: string) => change((s) => ({ ...s, [key]: value || undefined }), key)
  const mine = props.issues.filter((i) => i.step === step.id)
  const laneOf = (id: string) => laneIn(file, id)
  const outgoing = file.edges.filter((e) => e.source === step.id)
  const incoming = file.edges.filter((e) => e.target === step.id)
  const linked = new Set(outgoing.map((e) => e.target))
  const targets = file.nodes.filter((n) => n.id !== step.id && !linked.has(n.id))
  const types = STEP_TYPES.includes(step.type as never) ? [...STEP_TYPES] : [...STEP_TYPES, step.type]
  const showRaci = step.type !== 'start' && step.type !== 'end' && step.metadata?.kind !== 'group'

  return (
    <div className="editor" aria-label="Step details">
      <div className="editor-head">
        <span className={`type-chip ${step.type.startsWith('x-') ? 'custom' : step.type}`}>{TYPE_LABEL[step.type] ?? step.type}</span>
        <code className="id" title="The id used in the file">{step.id}</code>
        <span className="spacer" />
        <button className="icon-btn" title="Duplicate step (Ctrl+D)" aria-label="Duplicate step" onClick={() => props.onDuplicate(step.id)}><Icon name="copy" /></button>
        <button className="icon-btn danger" title="Delete step (Delete)" aria-label="Delete step" onClick={() => props.onDelete({ kind: 'step', id: step.id })}><Icon name="trash" /></button>
      </div>

      <label className="field">
        <span>Step name</span>
        <input
          ref={name}
          id="f-label"
          value={step.label}
          onChange={(e) => change((s) => ({ ...s, label: e.target.value }), 'label')}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === 'Escape') (e.preventDefault(), props.onLeave({ kind: 'step', id: step.id }))
          }}
        />
      </label>

      {mine.length > 0 && (
        <ul className="issues" aria-label="Problems with this step">
          {mine.map((i, k) => <li key={k}><Icon name="alert" size={14} /> {i.message}</li>)}
        </ul>
      )}

      <div className="row2">
        {step.metadata?.kind !== 'group' && <label className="field">
          <span>Type</span>
          <select id="f-type" value={step.type} onChange={(e) => props.onEdit((f) => setStepType(f, step.id, e.target.value))}>
            {types.map((t) => <option key={t} value={t}>{TYPE_LABEL[t] ?? t}</option>)}
          </select>
        </label>}
        {!!file.lanes?.length && (
          <label className="field">
            <span>Lane</span>
            <select id="f-lane" value={step.lane ?? ''} onChange={(e) => props.onEdit((f) => changeLane(f, step.id, e.target.value || undefined))}>
              {file.lanes.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
              <option value="">No lane</option>
            </select>
          </label>
        )}
      </div>

      <StylePicker file={file} steps={[step]} onEdit={props.onEdit} />

      {step.metadata?.kind === 'group' ? (
        <div className="row-actions">
          <button className="btn small" onClick={() => props.onSelectMembers(step.id)}>Select its {plural(file.nodes.filter((n) => n.metadata?.group === step.id).length, 'step')}</button>
          <button className="btn small" onClick={() => props.onEdit((f) => ungroup(f, step.id))}>Ungroup</button>
        </div>
      ) : file.nodes.some((n) => n.metadata?.kind === 'group') && (
        <label className="field">
          <span>Group</span>
          <select id="f-group" value={(step.metadata?.group as string | undefined) ?? ''} onChange={(e) => change((s) => {
            const { group: _old, ...rest } = s.metadata ?? {}
            const metadata = e.target.value ? { ...rest, group: e.target.value } : rest
            return { ...s, metadata: Object.keys(metadata).length ? metadata : undefined }
          }, 'group')}>
            <option value="">None</option>
            {file.nodes.filter((n) => n.metadata?.kind === 'group').map((g) => <option key={g.id} value={g.id}>{g.label || g.id}</option>)}
          </select>
        </label>
      )}

      {showRaci && (
        <fieldset>
          <legend>Who is involved</legend>
          {file.roles.length === 0 && <p className="hint">There are no roles yet.</p>}
          {file.roles.map((r) => {
            const have = lettersFor(step, r.id)
            return (
              <div className="raci-row" key={r.id}>
                <span className="role-name">{r.name}</span>
                <span className="letters" role="group" aria-label={`${r.name}`}>
                  {LETTER_ORDER.map((l) => (
                    <button
                      key={l}
                      className={`toggle ${l}`}
                      aria-pressed={have.includes(l)}
                      aria-label={`${r.name} ${LETTER_NAMES[l]}`}
                      title={LETTER_NAMES[l]}
                      onClick={() => change((s) => toggleLetter(s, r.id, l), `raci:${r.id}`)}
                    >{l}</button>
                  ))}
                </span>
              </div>
            )
          })}
          <button className="link" onClick={props.onSetup}>Add or change roles</button>
        </fieldset>
      )}

      {step.type === 'document' && <AccessEditor file={file} step={step} change={change} />}
      {step.type !== 'start' && step.type !== 'end' && step.type !== 'document' && step.metadata?.kind !== 'group' && <SubprocessEditor file={file} step={step} api={props.cat} change={change} />}

      <label className="field">
        <span>Description</span>
        <textarea id="f-description" rows={3} value={step.description ?? ''} onChange={(e) => text('description', e.target.value)} />
      </label>
      <div className="row2">
        <label className="field">
          <span>Time limit (SLA)</span>
          <input id="f-sla" placeholder="e.g. 2 working days" value={step.sla ?? ''} onChange={(e) => text('sla', e.target.value)} />
        </label>
      </div>
      <label className="field">
        <span>Notes</span>
        <textarea id="f-notes" rows={2} value={step.notes ?? ''} onChange={(e) => text('notes', e.target.value)} />
      </label>
      <FilesEditor step={step} change={change} />
      <HandoffsEditor file={file} step={step} api={props.cat} change={change} />

      <fieldset>
        <legend>Connects to</legend>
        {outgoing.length + incoming.length === 0 && <p className="hint">No links yet. Connect this step to another one.</p>}
        {outgoing.map((e) => (
          <div className="link-row" key={e.id}>
            <button className="link-target" onClick={() => props.onSelect({ kind: 'step', id: e.target })} title="Go to this step">
              <Icon name="chevronRight" size={14} /> {stepName(file, e.target)}{laneOf(e.target) && <span className="muted"> · {laneOf(e.target)}</span>}
            </button>
            <input
              aria-label={`Label for the link to ${stepName(file, e.target)}`}
              placeholder={step.type === 'decision' ? 'Yes, No…' : 'Label'}
              list="branch-labels"
              value={e.label ?? ''}
              onChange={(ev) => props.onEdit((f) => updateLink(f, e.id, { label: ev.target.value }), `link:${e.id}:label`)}
            />
            <button className="icon-btn small" aria-label={`Open the link to ${stepName(file, e.target)}`} title="Edit this link" onClick={() => props.onSelect({ kind: 'link', id: e.id })}><Icon name="edit" size={14} /></button>
            <button className="icon-btn small danger" aria-label={`Delete the link to ${stepName(file, e.target)}`} onClick={() => props.onEdit((f) => deleteLink(f, e.id))}><Icon name="close" size={14} /></button>
          </div>
        ))}
        {incoming.map((e) => (
          <div className="link-row incoming" key={e.id}>
            <button className="link-target" onClick={() => props.onSelect({ kind: 'step', id: e.source })} title="Go to this step">
              <Icon name="chevronRight" size={14} /> from {stepName(file, e.source)}{laneOf(e.source) && <span className="muted"> · {laneOf(e.source)}</span>}
            </button>
            <span className="muted">{e.label}</span>
            <span />
            <button className="icon-btn small danger" aria-label={`Delete the link from ${stepName(file, e.source)}`} onClick={() => props.onEdit((f) => deleteLink(f, e.id))}><Icon name="close" size={14} /></button>
          </div>
        ))}
        <datalist id="branch-labels">
          <option value="Yes" /><option value="No" /><option value="Approved" /><option value="Rejected" /><option value="Otherwise" />
        </datalist>
        <div className="row-actions">
          <select aria-label="Connect to another step" value="" onChange={(e) => {
            const v = e.target.value
            if (v) props.onEdit((f) => addLink(f, step.id, v))
          }}>
            <option value="">Connect to…</option>
            {targets.map((t) => <option key={t.id} value={t.id}>{t.label || t.id}</option>)}
          </select>
          {step.type !== 'end' && <button className="btn small" onClick={() => props.onAddAfter(step.id)}><Icon name="plus" size={14} /> Next step</button>}
        </div>
      </fieldset>

      <CommentThread file={file} target={{ kind: 'step', id: step.id }} list={step.comments ?? []} onEdit={props.onEdit} />

      <Fields
        value={step.metadata}
        onChange={(next) => change((s) => ({ ...s, metadata: next }), 'metadata')}
      />
      <div className="step-facts"><FieldGuide keys={Object.keys(step.metadata ?? {}).filter((k) => !isOwnMetadata(k))} /></div>
    </div>
  )
}

function LinkEditor(props: Common & Focus & { link: Link; onDelete(sel: NonNullable<Selection>): void }) {
  const { file, link } = props
  const label = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (props.focusReq === `link:${link.id}`) {
      label.current?.focus()
      props.onFocused()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.focusReq, link.id])
  const set = (patch: Partial<Pick<Link, 'label' | 'condition'>>, key: string) => props.onEdit((f) => updateLink(f, link.id, patch), `link:${link.id}:${key}`)
  return (
    <div className="editor" aria-label="Link details">
      <div className="editor-head">
        <span className="type-chip link">Link</span>
        <code className="id">{link.id}</code>
        <span className="spacer" />
        <button className="icon-btn danger" title="Delete link (Delete)" aria-label="Delete link" onClick={() => props.onDelete({ kind: 'link', id: link.id })}><Icon name="trash" /></button>
      </div>
      <p className="link-ends">
        <button className="link" onClick={() => props.onSelect({ kind: 'step', id: link.source })}>{stepName(file, link.source)}</button>
        <Icon name="chevronRight" size={14} />
        <button className="link" onClick={() => props.onSelect({ kind: 'step', id: link.target })}>{stepName(file, link.target)}</button>
      </p>
      <label className="field">
        <span>Label</span>
        <input
          ref={label}
          id="f-link-label"
          list="branch-labels"
          placeholder="Yes, No…"
          value={link.label ?? ''}
          onChange={(e) => set({ label: e.target.value }, 'label')}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === 'Escape') (e.preventDefault(), props.onLeave({ kind: 'link', id: link.id }))
          }}
        />
      </label>
      <label className="field">
        <span>Condition</span>
        <input id="f-link-condition" placeholder="When does this path apply? e.g. amount over 1000" value={link.condition ?? ''} onChange={(e) => set({ condition: e.target.value }, 'condition')} />
      </label>
      <datalist id="branch-labels">
        <option value="Yes" /><option value="No" /><option value="Approved" /><option value="Rejected" /><option value="Otherwise" />
      </datalist>
      <div className="row-actions">
        <button className="btn small" onClick={() => props.onEdit((f) => reverseLink(f, link.id))}><Icon name="swap" size={14} /> Reverse direction</button>
        {!!link.metadata?.via && <button className="btn small" onClick={() => props.onEdit((f) => setVia(f, link.id, undefined))}>Trace automatically</button>}
      </div>
      <CommentThread file={file} target={{ kind: 'link', id: link.id }} list={link.comments ?? []} onEdit={props.onEdit} />
    </div>
  )
}

/** Extra fields that other tools can read. The file keeps them as they are. */
function Fields({ value, onChange }: { value?: Record<string, unknown>; onChange(next: Record<string, unknown> | undefined): void }) {
  // what the app keeps here for itself (the block's key, its frame, its look) is not listed, and is not lost when the others change
  const entries = Object.entries(value ?? {}).filter(([k]) => !isOwnMetadata(k))
  const own = Object.fromEntries(Object.entries(value ?? {}).filter(([k]) => isOwnMetadata(k)))
  const put = (shown: Record<string, unknown>) => {
    const all = { ...own, ...shown }
    onChange(Object.keys(all).length ? all : undefined)
  }
  const [key, setKey] = useState('')
  const [text, setText] = useState('')
  const clash = !!key && key in (value ?? {})
  const shown = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v))
  const coerce = (old: unknown, v: string): unknown => {
    if (typeof old === 'string') return v
    try {
      return JSON.parse(v)
    } catch {
      return v
    }
  }
  const add = () => {
    if (!key.trim() || clash) return
    put({ ...Object.fromEntries(entries), [key.trim()]: text })
    setKey('')
    setText('')
  }
  const summary = useMemo(() => (entries.length ? `Extra fields (${entries.length})` : 'Extra fields'), [entries.length])
  return (
    <details className="fields" open={entries.length > 0}>
      <summary>{summary}</summary>
      <p className="hint">Anything your other tools need to keep with this step, such as a ticket id or a cost centre.</p>
      {entries.map(([k, v]) => (
        <div className="field-row" key={k}>
          <code>{k}</code>
          <input aria-label={`Value of ${k}`} value={shown(v)} onChange={(e) => put({ ...Object.fromEntries(entries), [k]: coerce(v, e.target.value) })} />
          <button className="icon-btn small danger" aria-label={`Remove ${k}`} onClick={() => {
            const rest = Object.fromEntries(entries.filter(([name]) => name !== k))
            put(rest)
          }}><Icon name="close" size={14} /></button>
        </div>
      ))}
      <div className="field-row">
        <input aria-label="New field name" placeholder="Name" value={key} onChange={(e) => setKey(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && add()} />
        <input aria-label="New field value" placeholder="Value" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && add()} />
        <button className="icon-btn small" aria-label="Add field" disabled={!key.trim() || clash} onClick={add}><Icon name="plus" size={14} /></button>
      </div>
      {clash && <p className="problem">A field with that name exists.</p>}
    </details>
  )
}
