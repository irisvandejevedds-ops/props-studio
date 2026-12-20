// Roles and lanes: who can appear in the RACI table, and which swimlanes the diagram has.
import { useEffect, useState } from 'react'
import { LETTERS, addLane, addRole, deleteLane, deleteRole, moveLane, moveRole, regroup, setLaneColor, tidy, updateLane, updateRole, type ProcessFile } from '../model'
import { LANE_COLORS } from '../palette'
import { Icon } from './icons'
import { Dialog, useKit } from './kit'

type Edit = (fn: (f: ProcessFile) => ProcessFile, key?: string) => void

/** A name that cannot be emptied: the file would not open again without it. */
function NameInput(props: { value: string; label: string; placeholder?: string; onCommit(v: string): void }) {
  const [text, setText] = useState(props.value)
  useEffect(() => {
    setText(props.value)
  }, [props.value])
  return (
    <input
      aria-label={props.label}
      placeholder={props.placeholder}
      value={text}
      onChange={(e) => {
        setText(e.target.value)
        if (e.target.value.trim()) props.onCommit(e.target.value)
      }}
      onBlur={() => (text.trim() ? props.onCommit(text.trim()) : setText(props.value))}
    />
  )
}

const usedOn = (file: ProcessFile, role: string) => file.nodes.filter((n) => LETTERS.some((l) => n.raci?.[l]?.includes(role))).length

export function SetupDialog(props: { file: ProcessFile; tab?: 'roles' | 'lanes'; onEdit: Edit; onClose(): void }) {
  const [tab, setTab] = useState<'roles' | 'lanes'>(props.tab ?? 'roles')
  const { file } = props
  return (
    <Dialog title="Roles and lanes" size="large" onClose={props.onClose} footer={<button className="btn primary" onClick={props.onClose}>Done</button>}>
      <div className="tabs" role="tablist" aria-label="Roles and lanes">
        <button role="tab" aria-selected={tab === 'roles'} onClick={() => setTab('roles')}>Roles <span className="count">{file.roles.length}</span></button>
        <button role="tab" aria-selected={tab === 'lanes'} onClick={() => setTab('lanes')}>Lanes <span className="count">{file.lanes?.length ?? 0}</span></button>
      </div>
      {tab === 'roles' ? <Roles file={file} onEdit={props.onEdit} /> : <Lanes file={file} onEdit={props.onEdit} />}
    </Dialog>
  )
}

function Roles({ file, onEdit }: { file: ProcessFile; onEdit: Edit }) {
  const kit = useKit()
  const [name, setName] = useState('')
  const [dept, setDept] = useState('')
  const first = file.roles.length === 0
  const add = () => {
    if (!name.trim()) return
    onEdit((f) => addRole(f, name, dept).file)
    setName('')
    document.getElementById('f-role-name')?.focus()
  }
  const remove = async (id: string, label: string) => {
    const used = usedOn(file, id)
    if (used) {
      const a = await kit.confirm({
        title: `Remove ${label}?`,
        body: <p>{label} is used on {used} {used === 1 ? 'step' : 'steps'}. Those assignments are removed too. You can undo this.</p>,
        actions: [{ label: 'Remove', value: 'ok', danger: true }, { label: 'Keep', value: 'cancel', primary: true }],
      })
      if (a !== 'ok') return
    }
    onEdit((f) => deleteRole(f, id))
  }
  return (
    <div className="setup">
      <p className="hint">A role is a person, a team or a job title that can be Responsible, Accountable, Consulted or Informed. The order here is the order of the columns in the RACI table.</p>
      {first && <p className="notice small">No roles yet. Add the first one below.</p>}
      <ul className="setup-list">
        {file.roles.map((r, i) => (
          <li key={r.id} className="setup-row">
            <NameInput value={r.name} label={`Name of role ${i + 1}`} onCommit={(v) => onEdit((f) => updateRole(f, r.id, { name: v }), `role:${r.id}:name`)} />
            <input aria-label={`Department of ${r.name}`} placeholder="Department (optional)" value={r.department ?? ''} onChange={(e) => onEdit((f) => updateRole(f, r.id, { department: e.target.value }), `role:${r.id}:dept`)} />
            <span className="usage" title="Steps where this role has a letter">{usedOn(file, r.id)} {usedOn(file, r.id) === 1 ? 'step' : 'steps'}</span>
            <span className="row-buttons">
              <button className="icon-btn small" aria-label={`Move ${r.name} up`} disabled={i === 0} onClick={() => onEdit((f) => moveRole(f, r.id, -1))}><Icon name="arrowUp" size={15} /></button>
              <button className="icon-btn small" aria-label={`Move ${r.name} down`} disabled={i === file.roles.length - 1} onClick={() => onEdit((f) => moveRole(f, r.id, 1))}><Icon name="arrowDown" size={15} /></button>
              <button className="icon-btn small danger" aria-label={`Remove ${r.name}`} onClick={() => void remove(r.id, r.name)}><Icon name="trash" size={15} /></button>
            </span>
          </li>
        ))}
      </ul>
      <form className="setup-add" onSubmit={(e) => (e.preventDefault(), add())}>
        <input id="f-role-name" aria-label="New role name" placeholder="New role, such as Finance clerk" value={name} onChange={(e) => setName(e.target.value)} />
        <input aria-label="New role department" placeholder="Department (optional)" value={dept} onChange={(e) => setDept(e.target.value)} />
        <button className="btn primary" type="submit" disabled={!name.trim()}><Icon name="plus" size={15} /> Add role</button>
      </form>
    </div>
  )
}

function Lanes({ file, onEdit }: { file: ProcessFile; onEdit: Edit }) {
  const kit = useKit()
  const [name, setName] = useState('')
  const lanes = file.lanes ?? []
  const add = () => {
    if (!name.trim()) return
    onEdit((f) => addLane(f, name).file)
    setName('')
    document.getElementById('f-lane-name')?.focus()
  }
  const remove = async (id: string, label: string, i: number) => {
    const count = file.nodes.filter((n) => n.lane === id).length
    const other = lanes[i === 0 ? 1 : i - 1]
    if (!count) return onEdit((f) => deleteLane(f, id))
    const a = await kit.confirm({
      title: `Remove the lane ${label}?`,
      body: <p>{count} {count === 1 ? 'step is' : 'steps are'} in this lane. Where should {count === 1 ? 'it' : 'they'} go?</p>,
      actions: [
        ...(other ? [{ label: `Move to ${other.name}`, value: 'move', primary: true }] : []),
        { label: other ? 'Leave without a lane' : 'Remove the lane', value: 'none', danger: !other },
        { label: 'Cancel', value: 'cancel' },
      ],
    })
    if (a === 'move') onEdit((f) => deleteLane(f, id, other!.id))
    else if (a === 'none') onEdit((f) => deleteLane(f, id))
  }
  const hasDepartments = file.roles.some((r) => r.department?.trim())
  return (
    <div className="setup">
      <p className="hint">Lanes are the horizontal bands of the diagram, usually one per team or role. Drag a step into a lane on the diagram to hand it over.</p>
      {!lanes.length && <p className="notice small">This process has no lanes. Adding the first lane puts every step in it.</p>}
      <ul className="setup-list">
        {lanes.map((l, i) => {
          const color = (l.metadata?.color as string | undefined) ?? ''
          return (
            <li key={l.id} className="setup-row lane-row">
              <span className="dot-color" style={{ background: color || 'var(--line)' }} aria-hidden="true" />
              <NameInput value={l.name} label={`Name of lane ${i + 1}`} onCommit={(v) => onEdit((f) => updateLane(f, l.id, { name: v }), `lane:${l.id}:name`)} />
              <select aria-label={`Colour of ${l.name}`} value={color} onChange={(e) => onEdit((f) => setLaneColor(f, l.id, e.target.value || undefined))}>
                <option value="">No colour</option>
                {LANE_COLORS.map((c) => <option key={c.hex} value={c.hex}>{c.name}</option>)}
                {color && !LANE_COLORS.some((c) => c.hex === color) && <option value={color}>Custom</option>}
              </select>
              <details className="lane-roles">
                <summary>{l.roles?.length ? `${l.roles.length} ${l.roles.length === 1 ? 'role' : 'roles'}` : 'Any role'}</summary>
                <div className="lane-role-list">
                  {file.roles.length === 0 && <p className="hint">Add roles first.</p>}
                  {file.roles.map((r) => (
                    <label key={r.id} className="check">
                      <input type="checkbox" checked={!!l.roles?.includes(r.id)} onChange={(e) => onEdit((f) => updateLane(f, l.id, { roles: e.target.checked ? [...(l.roles ?? []), r.id] : (l.roles ?? []).filter((x) => x !== r.id) }))} /> {r.name}
                    </label>
                  ))}
                  <p className="hint">When a lane lists roles, the checks flag a step whose Responsible role belongs to another lane.</p>
                </div>
              </details>
              <span className="row-buttons">
                <button className="icon-btn small" aria-label={`Move ${l.name} up`} disabled={i === 0} onClick={() => onEdit((f) => moveLane(f, l.id, -1))}><Icon name="arrowUp" size={15} /></button>
                <button className="icon-btn small" aria-label={`Move ${l.name} down`} disabled={i === lanes.length - 1} onClick={() => onEdit((f) => moveLane(f, l.id, 1))}><Icon name="arrowDown" size={15} /></button>
                <button className="icon-btn small danger" aria-label={`Remove ${l.name}`} onClick={() => void remove(l.id, l.name, i)}><Icon name="trash" size={15} /></button>
              </span>
            </li>
          )
        })}
      </ul>
      <form className="setup-add" onSubmit={(e) => (e.preventDefault(), add())}>
        <input id="f-lane-name" aria-label="New lane name" placeholder="New lane, such as Finance" value={name} onChange={(e) => setName(e.target.value)} />
        <button className="btn primary" type="submit" disabled={!name.trim()}><Icon name="plus" size={15} /> Add lane</button>
      </form>
      <h4>Rebuild the lanes</h4>
      {!!file.nodes.length && regroup(file, 'role') === file && <p className="hint">No step or record has anyone Responsible yet, so there is nothing to build lanes from. Add lanes by name above, or fill in who is responsible.</p>}
      <div className="row-actions">
        <button className="btn small" disabled={regroup(file, 'role') === file} onClick={() => onEdit((f) => regroup(f, 'role'))} title="One lane for each role, with every step in the lane of the role that does it">One lane per role</button>
        <button className="btn small" disabled={!hasDepartments} onClick={() => onEdit((f) => regroup(f, 'department'))} title={hasDepartments ? 'One lane per department' : 'Give roles a department first'}>One lane per department</button>
        <button className="btn small" disabled={!file.nodes.length} onClick={() => onEdit(tidy)} title="Lay every step out again in neat columns">Tidy the layout</button>
      </div>
      <p className="hint">These rearrange the diagram. Undo brings the old arrangement back.</p>
    </div>
  )
}
