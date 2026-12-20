// The key of a process: what each shape and colour stands for, and the one new processes start with.
import { drawnShape, lookOf, type LegendItem, type ProcessFile, type ShapeKind, type Step } from './types'

const GREY = '#bfbfbf'
const RED = '#ff8674'

export const BUILTIN_LEGEND: LegendItem[] = [
  { label: 'Task / Activity', shape: 'task', color: GREY },
  { label: 'Subprocess', shape: 'subprocess', color: GREY },
  { label: '# Internal Step of the Same Process', shape: 'subprocess', color: '#8fd6bd' },
  { label: 'External Process (Processes external to the core processes)', shape: 'subprocess', color: RED },
  { label: 'Core Process', shape: 'subprocess', color: '#b7dd79' },
  { label: 'Notes', shape: 'note', color: GREY },
  { label: 'Input / Output', shape: 'terminator', color: GREY },
  { label: 'Database', shape: 'database', color: GREY },
  { label: 'Document', shape: 'document', color: RED },
  { label: 'Gateway', shape: 'decision', color: GREY },
  { label: 'Group', shape: 'group', color: GREY },
]

/** The entries drawn on this process: none when the legend is switched off, and never the entries that are. */
export const shownLegend = (file: ProcessFile): LegendItem[] => (file.metadata?.legendOff ? [] : (file.legend ?? []).filter((l) => !l.off))

/** A process made here starts with the default key, unless it brought its own. */
export const withLegend = (file: ProcessFile, standard: LegendItem[] | undefined): ProcessFile => (file.legend ? file : { ...file, legend: structuredClone(standard ?? BUILTIN_LEGEND) })

/** The shape a step is seen to have, whether or not one was chosen for it. */
const seen = (s: Step): ShapeKind => drawnShape(s) ?? (s.type === 'start' || s.type === 'end' ? 'terminator' : s.type === 'document' ? 'document' : 'task')
const same = (a?: string, b?: string) => (a ?? '').toLowerCase() === (b ?? '').toLowerCase()

/** Shapes that carry a meaning by themselves, whatever colour they are. */
const TELLING: ShapeKind[] = ['decision', 'database', 'document', 'note']

/**
 * The legend entry a block is an example of, or -1. In order: the one it is tied to; the one drawn just like it;
 * the only one with its telling shape; the only one with its colour.
 */
export function entryFor(file: ProcessFile, s: Step): number {
  const frame = s.metadata?.kind === 'group'
  const all = (file.legend ?? []).map((l, i) => ({ l, i })).filter((e) => (e.l.shape === 'group') === frame)
  const only = (match: (l: LegendItem) => boolean) => {
    const found = all.filter((e) => match(e.l))
    return found.length === 1 ? found[0]!.i : -1
  }
  const look = lookOf(s)
  if (look.entry && all.some((e) => e.l.id === look.entry)) return all.find((e) => e.l.id === look.entry)!.i
  if (frame) return only(() => true)
  const shape = seen(s)
  const exact = all.filter((e) => e.l.shape === shape && same(e.l.color, look.color))
  if (exact.length) return exact.length === 1 ? exact[0]!.i : -1
  const byShape = TELLING.includes(shape) ? only((l) => l.shape === shape) : -1
  if (byShape >= 0) return byShape
  return look.color ? only((l) => same(l.color, look.color)) : -1
}

/** The blocks an entry stands for. */
export const blocksUsing = (file: ProcessFile, index: number): Step[] => file.nodes.filter((s) => entryFor(file, s) === index)

/** Changes what an entry looks like, and every block it stands for with it. A null colour clears it. */
export function restyleEntry(file: ProcessFile, index: number, patch: { shape?: ShapeKind; color?: string | null }): ProcessFile {
  const old = file.legend?.[index]
  if (!old) return file
  let id = old.id
  for (let n = 1; !id; n++) if (!file.legend!.some((l) => l.id === `k${n}`)) id = `k${n}`
  const next: LegendItem = { ...old, id, shape: patch.shape ?? old.shape }
  if (patch.color === null) delete next.color
  else if (patch.color) next.color = patch.color
  // turning an entry into a group (or back) cannot turn blocks into frames, so they are left as they are
  const users = new Set((old.shape === 'group') === (next.shape === 'group') ? blocksUsing(file, index).map((s) => s.id) : [])
  return {
    ...file,
    legend: file.legend!.map((l, i) => (i === index ? next : l)),
    nodes: file.nodes.map((s) => {
      if (!users.has(s.id)) return s
      // only what was changed changes: an orange database stays orange when the entry's shape is what moved
      const look = { ...lookOf(s), entry: id }
      if (patch.shape && patch.shape !== 'group') look.shape = patch.shape
      if (patch.color === null) delete look.color
      else if (patch.color) look.color = patch.color
      return { ...s, metadata: { ...s.metadata, look } }
    }),
  }
}

/** The kind of step a legend entry adds. */
export const typeFor = (shape: ShapeKind): string => (shape === 'decision' ? 'decision' : shape === 'document' ? 'document' : 'task')
