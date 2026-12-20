// Choosing how blocks are drawn: a legend entry, or a shape and a colour.
import { useEffect, useRef } from 'react'
import { drawnShape, lookOf, type ProcessFile, type ShapeKind, type Step } from '../types'
import { setLook } from '../model'

const SHAPE_NAMES: Partial<Record<ShapeKind, string>> = { task: 'Box', subprocess: 'Subprocess', decision: 'Diamond', terminator: 'Rounded', document: 'Document', database: 'Database', note: 'Note' }
const ALL_SHAPES: Partial<Record<ShapeKind, string>> = { ...SHAPE_NAMES, group: 'Group frame' }
export const COLOURS: [string, string][] = [['#bfbfbf', 'Grey'], ['#ff8674', 'Red'], ['#f9b56b', 'Orange'], ['#f3e600', 'Yellow'], ['#b7dd79', 'Green'], ['#8fd6bd', 'Teal'], ['#bccdf5', 'Blue'], ['#d7c3f1', 'Violet']]

export const Swatch = ({ shape, color }: { shape?: ShapeKind; color?: string }) => <i className={`shape-swatch look-${shape ?? 'auto'}`} style={color ? { background: color } : undefined} aria-hidden="true" />

/** A colour of one's own. It reports the colour settled on, not every one passed over on the way. */
function AnyColour(props: { value?: string; onPick(color: string): void }) {
  const input = useRef<HTMLInputElement>(null)
  const pick = useRef(props.onPick)
  pick.current = props.onPick
  useEffect(() => {
    const el = input.current!
    const done = () => pick.current(el.value)
    el.addEventListener('change', done)
    return () => el.removeEventListener('change', done)
  }, [])
  const value = /^#[0-9a-f]{6}$/i.test(props.value ?? '') ? props.value! : '#ffffff'
  useEffect(() => void (input.current!.value = value), [value])
  return <input ref={input} type="color" aria-label="Another colour" title="Another colour" defaultValue={value} />
}

/** Shapes to pick by sight. `value` is '' for the usual one, offered only when `auto` is. */
export function ShapeChoices(props: { value?: string; auto?: boolean; frames?: boolean; onPick(shape: ShapeKind | null): void }) {
  const names = props.frames ? ALL_SHAPES : SHAPE_NAMES
  return (
    <div className="style-row" role="group" aria-label="Shape">
      {props.auto && <button type="button" className="style-choice text" aria-pressed={props.value === ''} title="The usual shape for this type of step" onClick={() => props.onPick(null)}>Auto</button>}
      {(Object.keys(names) as ShapeKind[]).map((k) => (
        <button key={k} type="button" className="style-choice" title={names[k]} aria-label={names[k]} aria-pressed={props.value === k} onClick={() => props.onPick(k)}><Swatch shape={k} /></button>
      ))}
    </div>
  )
}

export function ColourChoices(props: { value?: string; onPick(color: string | null): void }) {
  const value = props.value?.toLowerCase()
  return (
    <div className="style-row" role="group" aria-label="Colour">
      <button type="button" className="style-choice text" aria-pressed={value === ''} onClick={() => props.onPick(null)}>None</button>
      {COLOURS.map(([hex, name]) => <button key={hex} type="button" className="colour-choice" style={{ background: hex }} title={name} aria-label={name} aria-pressed={value === hex} onClick={() => props.onPick(hex)} />)}
      <AnyColour value={props.value} onPick={props.onPick} />
    </div>
  )
}

export function StylePicker(props: { file: ProcessFile; steps: Step[]; onEdit(fn: (f: ProcessFile) => ProcessFile, key?: string): void }) {
  // Undo can remove every selected step for one render, before the selection is cleared
  if (!props.steps.length) return null
  const ids = props.steps.map((s) => s.id)
  const shared = (pick: (s: Step) => string): string | undefined => (props.steps.every((s) => pick(s) === pick(props.steps[0]!)) ? pick(props.steps[0]!) : undefined)
  const frames = props.steps.every((s) => s.metadata?.kind === 'group')
  const shape = shared((s) => lookOf(s).shape ?? '')
  const color = shared((s) => (lookOf(s).color ?? '').toLowerCase())
  const set = (patch: Parameters<typeof setLook>[2]) => props.onEdit((f) => setLook(f, ids, patch))
  const legend = (props.file.legend ?? []).filter((l) => !l.off && l.shape !== 'group')
  return (
    <fieldset className="style-picker">
      <legend>Style</legend>
      {!frames && !!legend.length && (
        <div className="style-row" role="group" aria-label="From the legend">
          {legend.map((l, i) => (
            <button key={i} type="button" className="style-choice" title={l.label} aria-label={l.label} aria-pressed={shape === l.shape && color === (l.color ?? '').toLowerCase()} onClick={() => set({ shape: l.shape, color: l.color ?? null, entry: l.id })}>
              <Swatch shape={l.shape} color={l.color} />
            </button>
          ))}
        </div>
      )}
      {!frames && <ShapeChoices auto value={shape} onPick={(k) => set({ shape: k })} />}
      <ColourChoices value={color} onPick={(c) => set({ color: c })} />
      {!frames && shape !== undefined && drawnShape(props.steps[0]!) === 'decision' && props.steps[0]!.type !== 'decision' && <p className="hint">A diamond shape alone does not make a decision: change the type for that.</p>}
    </fieldset>
  )
}
