// The register of documents as a table, and the RACI table, for the review page (the app's own Records tab and overview are in Records.tsx and Overview.tsx).
import { Fragment, useCallback, useEffect, useRef, useState } from 'react'
import { safeLink, type RegisterRow } from '../register'
import { lettersFor } from '../model'
import type { ProcessFile } from '../types'
import { Icon } from './icons'
import { LETTER_ORDER } from './Matrix'

export function LinkText({ url, title }: { url: string; title?: string }) {
  const href = safeLink(url)
  if (!url) return <span className="muted">none</span>
  const text = title || url.replace(/^https?:\/\//, '')
  return href ? <a href={href} target="_blank" rel="noopener noreferrer" title={url}>{text}</a> : <span title={url}>{text}</span>
}

type Key = 'name' | 'kind' | 'process' | 'responsible' | 'location' | 'readers' | 'editors' | 'description' | 'links'
const COLUMNS: [Key, string][] = [['name', 'Document'], ['kind', 'Type'], ['process', 'Process'], ['responsible', 'Responsible'], ['location', 'Location'], ['readers', 'Readers'], ['editors', 'Editors'], ['description', 'Description'], ['links', 'Links']]
/** the columns whose values repeat, so that picking and grouping by them means something */
const BY_VALUE: Key[] = ['kind', 'process', 'responsible', 'location', 'readers', 'editors']
const NONE = '(none)'
/** What a cell says, as a list of words */
const wordsOf = (r: RegisterRow, key: Key): string[] => (key === 'process' ? [r.processName] : key === 'links' ? r.links.map((l) => l.title || l.url) : [r[key]].flat())
const valuesOf = (r: RegisterRow, key: Key): string[] => {
  const v = wordsOf(r, key).filter((x): x is string => !!x)
  return v.length ? v : [NONE]
}
const sortText = (r: RegisterRow, key: Key) => wordsOf(r, key).join(', ')
const distinct = (rows: RegisterRow[], key: Key) => [...new Set(rows.flatMap((r) => valuesOf(r, key)))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))

interface View {
  sort?: { key: Key; down: boolean }
  group?: Key
  /** the values picked in a column; a column that is not here shows everything */
  only: Partial<Record<Key, string[]>>
}

/** What a column heading opens: sort it, group by it, and pick which values to show. */
function ColumnMenu({ at, column, title, rows, view, onView, onClose }: { at: { x: number; y: number }; column: Key; title: string; rows: RegisterRow[]; view: View; onView(next: View): void; onClose(): void }) {
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const away = (e: Event) => {
      if (!box.current?.contains(e.target as Node)) onClose()
    }
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') (e.preventDefault(), e.stopPropagation(), onClose())
    }
    document.addEventListener('pointerdown', away, true)
    document.addEventListener('keydown', key, true)
    window.addEventListener('resize', onClose)
    box.current?.querySelector('button')?.focus()
    return () => {
      document.removeEventListener('pointerdown', away, true)
      document.removeEventListener('keydown', key, true)
      window.removeEventListener('resize', onClose)
    }
  }, [onClose])
  const all = BY_VALUE.includes(column) ? distinct(rows, column) : []
  const picked = view.only[column] ?? all
  const toggle = (value: string) => {
    const next = picked.includes(value) ? picked.filter((v) => v !== value) : [...picked, value]
    const only = { ...view.only, [column]: next }
    if (next.length === all.length) delete only[column]
    onView({ ...view, only })
  }
  const item = (label: string, on: boolean, run: () => void) => (
    <button type="button" className="menu-item" aria-pressed={on} onClick={() => (run(), onClose())}>
      <span className="tick">{on && <Icon name="check" size={14} />}</span>{label}
    </button>
  )
  const sorted = (down: boolean) => view.sort?.key === column && view.sort.down === down
  return (
    <div ref={box} className="menu col-menu" role="dialog" aria-label={`${title} column`} style={{ left: Math.max(8, Math.min(at.x, window.innerWidth - 260)), top: at.y, maxHeight: Math.max(200, window.innerHeight - at.y - 12) }}>
      {item('Sort A to Z', sorted(false), () => onView({ ...view, sort: sorted(false) ? undefined : { key: column, down: false } }))}
      {item('Sort Z to A', sorted(true), () => onView({ ...view, sort: sorted(true) ? undefined : { key: column, down: true } }))}
      {all.length > 0 && (
        <>
          {item(`Group by ${title.toLowerCase()}`, view.group === column, () => onView({ ...view, group: view.group === column ? undefined : column }))}
          <div className="col-values">
            <div className="col-values-head">
              <b>Show</b>
              <button type="button" className="link" onClick={() => onView({ ...view, only: { ...view.only, [column]: undefined } })}>All</button>
              <button type="button" className="link" onClick={() => onView({ ...view, only: { ...view.only, [column]: [] } })}>None</button>
            </div>
            {all.map((v) => (
              <label key={v}>
                <input type="checkbox" checked={picked.includes(v)} onChange={() => toggle(v)} />
                <span>{v}</span>
                <i>{rows.filter((r) => valuesOf(r, column).includes(v)).length}</i>
              </label>
            ))}
          </div>
        </>
      )}
    </div>
  )
}

/** The register as a table. Every heading sorts, and groups and filters where its values repeat. */
export function RegisterTable({ rows, onOpen, picked, counts, search }: { rows: RegisterRow[]; onOpen?(row: RegisterRow): void; picked?: { process: string; step: string }; counts?: Map<string, number>; search?: boolean }) {
  const [view, setView] = useState<View>({ only: {} })
  const [q, setQ] = useState('')
  const [menu, setMenu] = useState<{ key: Key; x: number; y: number }>()
  const [shut, setShut] = useState<string[]>([])
  const close = useCallback(() => setMenu(undefined), [])
  const table = useRef<HTMLTableElement>(null)
  useEffect(() => {
    table.current?.querySelector('tr.picked')?.scrollIntoView({ block: 'center' })
  }, [picked?.process, picked?.step])

  const isPicked = (r: RegisterRow) => picked?.process === r.process && picked.step === r.step
  const needle = q.trim().toLowerCase()
  const filtered = (Object.entries(view.only) as [Key, string[] | undefined][]).filter((e): e is [Key, string[]] => !!e[1])
  // the block selected on the diagram is always listed, whatever the filters say
  const shown = rows.filter((r) => isPicked(r) || (filtered.every(([k, values]) => valuesOf(r, k).some((v) => values.includes(v))) && (!needle || COLUMNS.some(([k]) => sortText(r, k).toLowerCase().includes(needle)))))
  if (view.sort) shown.sort((a, b) => sortText(a, view.sort!.key).localeCompare(sortText(b, view.sort!.key), undefined, { numeric: true }) * (view.sort!.down ? -1 : 1))
  const groups: { name?: string; rows: RegisterRow[] }[] = view.group
    ? distinct(shown, view.group).map((name) => ({ name, rows: shown.filter((r) => valuesOf(r, view.group!).includes(name)) }))
    : [{ rows: shown }]
  const title = (key: Key) => COLUMNS.find(([k]) => k === key)![1]
  const active = filtered.length > 0 || !!view.group || !!view.sort

  const row = (r: RegisterRow) => (
    <tr key={`${r.process}:${r.step}`} className={isPicked(r) ? 'picked' : undefined} tabIndex={onOpen ? 0 : undefined} onClick={onOpen ? () => onOpen(r) : undefined} onKeyDown={onOpen ? (e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) (e.preventDefault(), onOpen(r)) } : undefined}>
      <td className="doc-name">{onOpen ? <button className="link" onClick={(e) => (e.stopPropagation(), onOpen(r))}>{r.name}</button> : r.name}{!!counts?.get(`${r.process}:${r.step}`) && <i className="count bad" title="Open comments on this record">{counts.get(`${r.process}:${r.step}`)}</i>}</td>
      <td>{r.kind}</td>
      <td>{r.processName}</td>
      <td>{r.responsible.join(', ') || <span className="muted">no one</span>}</td>
      <td>{r.location}</td>
      <td>{r.readers.join(', ')}</td>
      <td>{r.editors.join(', ')}</td>
      <td>{r.description}</td>
      <td>{r.links.length ? r.links.map((l, i) => <Fragment key={i}>{i > 0 && ', '}<LinkText url={l.url} title={l.title} /></Fragment>) : <span className="muted">none</span>}</td>
    </tr>
  )

  return (
    <>
      {search && (
        <div className="register-tools">
          <input type="search" placeholder="Search records" aria-label="Search records" value={q} onChange={(e) => setQ(e.target.value)} />
          <span className="hint" aria-live="polite">{shown.length === rows.length ? `${rows.length} records` : `${shown.length} of ${rows.length}`}</span>
        </div>
      )}
      {active && (
        <div className="register-active">
          {view.group && <button type="button" className="filter-chip" title="Stop grouping" onClick={() => setView({ ...view, group: undefined })}>Grouped by {title(view.group).toLowerCase()} ×</button>}
          {view.sort && <button type="button" className="filter-chip" title="Stop sorting" onClick={() => setView({ ...view, sort: undefined })}>{title(view.sort.key)} {view.sort.down ? 'Z to A' : 'A to Z'} ×</button>}
          {filtered.map(([k, values]) => (
            <button key={k} type="button" className="filter-chip" title="Remove this filter" onClick={() => setView({ ...view, only: { ...view.only, [k]: undefined } })}>{title(k)}: {values.length > 2 ? `${values.length} picked` : values.join(', ') || 'nothing'} ×</button>
          ))}
          <button type="button" className="link" onClick={() => setView({ only: {} })}>Clear all</button>
        </div>
      )}
      <div className="table-scroll register-scroll">
        <table className="register-table register" ref={table}>
          <thead><tr>{COLUMNS.map(([key, name]) => (
            <th key={key} aria-sort={view.sort?.key === key ? (view.sort.down ? 'descending' : 'ascending') : undefined}>
              <button type="button" className={view.only[key] ? 'on' : undefined} aria-haspopup="dialog" title={BY_VALUE.includes(key) ? `Sort, filter or group by ${name.toLowerCase()}` : `Sort by ${name.toLowerCase()}`} onClick={(e) => {
                const at = e.currentTarget.getBoundingClientRect()
                setMenu({ key, x: at.left, y: at.bottom + 4 })
              }}>{name}<span aria-hidden="true">{view.sort?.key === key ? (view.sort.down ? '↓' : '↑') : '▾'}</span></button>
            </th>
          ))}</tr></thead>
          {groups.map((g) => {
            const open = !g.name || !shut.includes(g.name)
            return (
              <tbody key={g.name ?? ''}>
                {g.name && (
                  <tr className="group-row">
                    <th colSpan={COLUMNS.length}><button type="button" aria-expanded={open} onClick={() => setShut((s) => (open ? [...s, g.name!] : s.filter((x) => x !== g.name)))}>{open ? '▾' : '▸'} {g.name} <i>{g.rows.length}</i></button></th>
                  </tr>
                )}
                {open && g.rows.map(row)}
              </tbody>
            )
          })}
        </table>
      </div>
      {shown.length === 0 && <p className="hint">Nothing matches.</p>}
      {menu && <ColumnMenu at={menu} column={menu.key} title={title(menu.key)} rows={rows} view={view} onView={setView} onClose={close} />}
    </>
  )
}

/** Who is Responsible, Accountable, Consulted and Informed on each step, read only. A click picks the step. */
export function RaciTable({ file, picked, counts, onPick }: { file: ProcessFile; picked?: string; counts?: Map<string, number>; onPick(id: string): void }) {
  const steps = file.nodes.filter((n) => n.type !== 'start' && n.type !== 'end' && n.type !== 'document')
  if (!file.roles.length || !steps.length) return <p className="hint">This process has no roles or steps to show yet.</p>
  return (
    <div className="table-scroll">
      <table className="register-table raci-table">
        <thead><tr><th>Step</th>{file.roles.map((r) => <th key={r.id} className="role-col" title={r.name}>{r.name}</th>)}</tr></thead>
        <tbody>
          {steps.map((s) => (
            <tr key={s.id} className={s.id === picked ? 'picked' : undefined} onClick={() => onPick(s.id)} tabIndex={0} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') (e.preventDefault(), onPick(s.id)) }}>
              <td className="doc-name">{s.label || s.id}{!!counts?.get(s.id) && <i className="count bad" title="Open comments on this RACI">{counts.get(s.id)}</i>}</td>
              {file.roles.map((r) => <td key={r.id} className="letters-cell">{LETTER_ORDER.filter((l) => lettersFor(s, r.id).includes(l)).join(' ')}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
