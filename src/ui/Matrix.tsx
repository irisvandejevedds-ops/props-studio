// The RACI matrix: one row per step, one column per role.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { LETTERS, flowOrder, hasRaci, lettersFor, nextLetters, setLetters, tally, toggleLetter, updateStep, type Letter, type ProcessFile } from '../model'
import type { Issue } from '../validate'
import { byStep } from '../validate'
import { isRealChange } from '../diff'
import type { Changes } from '../useVersions'
import { takesPart } from '../views'
import { Icon } from './icons'
import { ChangesBar, DiffMark } from './Versions'

export const LETTER_NAMES: Record<Letter, string> = { R: 'Responsible', A: 'Accountable', C: 'Consulted', I: 'Informed' }
export const LETTER_ORDER: Letter[] = ['R', 'A', 'C', 'I']

export function Matrix(props: {
  file: ProcessFile
  selected?: string
  issues: Issue[]
  order: 'flow' | 'file'
  /** The roles in view (a role, or the roles a person fills). Empty means they take part in nothing here. */
  focusRoles?: string[]
  /** Who is in view, for the note */
  focusLabel?: string
  /** What changed since another version: new and edited steps are marked, letters added or removed are drawn, and removed steps are listed */
  changes?: Changes
  /** A role clicked in the header: look through it, or stop */
  onFocusRole(id: string | undefined): void
  /** The control that changes who is in view */
  viewAs?: ReactNode
  onPick(id: string): void
  onEdit(fn: (f: ProcessFile) => ProcessFile, key?: string): void
  onSetup(): void
}) {
  const { file, selected, focusRoles } = props
  const diff = props.changes?.base ? props.changes : undefined
  const focused = (id: string) => !!focusRoles?.includes(id)
  const [everyStep, setEveryStep] = useState(false)
  const problems = useMemo(() => byStep(props.issues), [props.issues])
  const totals = useMemo(() => tally(file), [file])
  const [q, setQ] = useState('')
  const [only, setOnly] = useState(false)
  const table = useRef<HTMLTableElement>(null)

  const all = useMemo(() => (props.order === 'flow' ? flowOrder(file) : file.nodes).filter(hasRaci), [file, props.order])
  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase()
    return all.filter((s) => {
      if (focusRoles && !everyStep && !takesPart(s, focusRoles)) return false
      if (only && !problems.has(s.id)) return false
      if (!needle) return true
      const lane = file.lanes?.find((l) => l.id === s.lane)?.name ?? ''
      if (s.label.toLowerCase().includes(needle) || lane.toLowerCase().includes(needle)) return true
      return file.roles.some((r) => r.name.toLowerCase().includes(needle) && lettersFor(s, r.id).length)
    })
  }, [all, q, only, problems, file, focusRoles, everyStep])

  useEffect(() => {
    if (selected) table.current?.querySelector(`[data-row="${CSS.escape(selected)}"]`)?.scrollIntoView({ block: 'center' })
  }, [selected])

  const change = (step: string, role: string, fn: (l: Letter[]) => Letter[]) =>
    props.onEdit((f) => updateStep(f, step, (s) => setLetters(s, role, fn(lettersFor(s, role)))), `raci:${step}:${role}`)

  const key = (e: React.KeyboardEvent) => {
    const cell = (e.target as HTMLElement).closest<HTMLElement>('[data-cell]')
    if (!cell || e.ctrlKey || e.metaKey || e.altKey) return
    const r = Number(cell.dataset.r)
    const c = Number(cell.dataset.c)
    const step = rows[r]
    const role = file.roles[c]
    if (!step || !role) return
    const go = (rr: number, cc: number) => {
      e.preventDefault()
      table.current?.querySelector<HTMLElement>(`[data-r="${Math.max(0, Math.min(rows.length - 1, rr))}"][data-c="${Math.max(0, Math.min(file.roles.length - 1, cc))}"]`)?.focus()
    }
    const k = e.key.length === 1 ? e.key.toUpperCase() : e.key
    if ((LETTERS as readonly string[]).includes(k)) {
      e.preventDefault()
      props.onEdit((f) => updateStep(f, step.id, (s) => toggleLetter(s, role.id, k as Letter)), `raci:${step.id}:${role.id}`)
    } else if (k === 'Backspace' || k === 'Delete' || k === '0') {
      e.preventDefault()
      change(step.id, role.id, () => [])
    } else if (k === 'ArrowUp') go(r - 1, c)
    else if (k === 'ArrowDown') go(r + 1, c)
    else if (k === 'ArrowLeft') go(r, c - 1)
    else if (k === 'ArrowRight') go(r, c + 1)
    else if (k === 'Home') go(r, 0)
    else if (k === 'End') go(r, file.roles.length - 1)
  }

  if (!file.roles.length) {
    return (
      <div className="empty">
        <p>This process has no roles yet. A role is a person, team or job that appears in the RACI table.</p>
        <button className="btn primary" onClick={props.onSetup}>Add roles</button>
      </div>
    )
  }

  return (
    <div className="matrix-wrap" data-tone={props.changes?.tone}>
      {props.changes && <ChangesBar changes={props.changes} />}
      <div className="matrix-tools">
        <label className="search">
          <Icon name="search" size={15} />
          <input type="search" placeholder="Find a step or role" aria-label="Find a step or role" value={q} onChange={(e) => setQ(e.target.value)} />
        </label>
        <label className="check">
          <input type="checkbox" checked={only} onChange={(e) => setOnly(e.target.checked)} /> Problems only
        </label>
        {props.viewAs}
        <button className="btn small" onClick={props.onSetup}><Icon name="users" size={14} /> Roles</button>
      </div>
      {focusRoles && (
        <p className="focus-note">
          {focusRoles.length
            ? <>Showing <b>{props.focusLabel}</b> {everyStep ? 'among every step' : `on the ${rows.length} ${rows.length === 1 ? 'step' : 'steps'} they take part in`}.</>
            : <><b>{props.focusLabel}</b> takes no part in this process.</>}{' '}
          <label className="check"><input type="checkbox" checked={everyStep} onChange={(e) => setEveryStep(e.target.checked)} /> Every step</label>{' '}
          <button className="link" onClick={() => props.onFocusRole(undefined)}>Show everyone</button>
        </p>
      )}
      <div className="scroll">
        <table className="matrix" ref={table} onKeyDown={key}>
          <thead>
            <tr>
              <th scope="col" className="stub">Step</th>
              {file.roles.map((r) => (
                <th scope="col" key={r.id} className={focused(r.id) ? 'focus' : ''}>
                  <button className="role-head" aria-pressed={focused(r.id)} title={`Look at the process as ${r.name}`} onClick={() => props.onFocusRole(focusRoles?.length === 1 && focused(r.id) ? undefined : r.id)}>
                    <span>{r.name}</span>
                    {r.department && <small>{r.department}</small>}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((s, ri) => {
              const flagged = problems.get(s.id)
              const lane = file.lanes?.find((l) => l.id === s.lane)?.name
              const stepChange = diff?.index.steps.get(s.id)
              const mark = stepChange && isRealChange(stepChange) ? stepChange.kind : undefined
              return (
                <tr key={s.id} data-row={s.id} className={`${s.id === selected ? 'sel' : ''}${mark ? ` diff-${mark}` : ''}`}>
                  <th scope="row">
                    <button className="step-name" onClick={() => props.onPick(s.id)}>
                      <span>{s.label || 'Untitled step'}</span>
                      {lane && <small>{lane}</small>}
                    </button>
                    {mark && <DiffMark kind={mark} />}
                    {flagged && <span className="mark" title={flagged.join('. ')} aria-label={`Problems: ${flagged.join('. ')}`}><Icon name="alert" size={14} /></span>}
                  </th>
                  {file.roles.map((r, ci) => {
                    const letters = LETTER_ORDER.filter((l) => lettersFor(s, r.id).includes(l))
                    const cell = diff?.index.cells.get(s.id)?.get(r.id)
                    const added = new Set(cell?.filter((c) => c.kind === 'added').map((c) => c.letter))
                    const gone = LETTER_ORDER.filter((l) => cell?.some((c) => c.kind === 'removed' && c.letter === l))
                    return (
                      <td key={r.id} className={`${focused(r.id) ? 'focus' : ''}${cell ? ' diff-cell' : ''}`}>
                        <button
                          className="cell"
                          data-cell
                          data-r={ri}
                          data-c={ci}
                          aria-label={`${r.name} on ${s.label || 'Untitled step'}: ${letters.map((l) => LETTER_NAMES[l]).join(' and ') || 'nothing'}. Press to change, or type R, A, C or I.`}
                          onClick={() => change(s.id, r.id, nextLetters)}
                        >
                          {letters.length || gone.length ? letters.map((l) => <span className={`badge ${l}${added.has(l) ? ' diff-letter' : ''}`} key={l} title={added.has(l) ? 'Added since the version compared with' : undefined}>{l}</span>) : <span className="none">·</span>}
                          {gone.map((l) => <span className={`badge ${l} ghost`} key={`gone-${l}`} title="Removed since the version compared with" aria-label={`${LETTER_NAMES[l]} removed`}>{l}</span>)}
                        </button>
                      </td>
                    )
                  })}
                </tr>
              )
            })}
            {(diff?.index.removedSteps ?? []).filter((r) => hasRaci(r.step)).map((r) => (
              <tr key={`removed-${r.id}`} className="diff-removed" data-row-removed={r.id}>
                <th scope="row">
                  <span className="step-name ghosted"><span>{r.step.label || 'Untitled step'}</span></span>
                  <DiffMark kind="removed" />
                </th>
                {file.roles.map((ro) => (
                  <td key={ro.id}>
                    {LETTER_ORDER.filter((l) => lettersFor(r.step, ro.id).includes(l)).map((l) => <span className={`badge ${l} ghost`} key={l}>{l}</span>)}
                  </td>
                ))}
              </tr>
            ))}
            {!rows.length && (
              <tr><td className="none-found" colSpan={file.roles.length + 1}>{all.length ? 'No step matches.' : 'No steps that need a RACI yet. Add a task on the diagram.'}</td></tr>
            )}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row" className="stub">Totals</th>
              {file.roles.map((r) => {
                const t = totals.get(r.id)!
                const parts = LETTER_ORDER.filter((l) => t[l])
                return (
                  <td key={r.id} className={focused(r.id) ? 'focus' : ''} title={parts.map((l) => `${LETTER_NAMES[l]} on ${t[l]}`).join(', ') || 'Not used'}>
                    {parts.length ? parts.map((l) => <span key={l} className="tot"><b className={l}>{l}</b>{t[l]}</span>) : <span className="none">·</span>}
                  </td>
                )
              })}
            </tr>
          </tfoot>
        </table>
      </div>
      <p className="key">
        {LETTER_ORDER.map((l) => <span key={l}><span className={`badge ${l}`}>{l}</span>{LETTER_NAMES[l]}</span>)}
      </p>
      <p className="hint">Press a cell to cycle through the letters. With a cell selected, type R, A, C or I to switch a letter on or off, and Backspace to clear it.</p>
    </div>
  )
}
