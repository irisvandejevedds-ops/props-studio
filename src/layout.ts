// Where steps and lanes sit on the canvas. File positions are relative to the step's lane.
import { entryFor } from './legend'
import { drawnShape, type Point, type ProcessFile, type Step } from './types'

export const LABEL_W = 40
export const LANE_H = 160 // minimum lane height
export const NODE_W = 168
export const NODE_H = 76
export const COL_W = 224
export const PAD = 20
export const GAP = 16
const LANE_PAD = 12

export interface Band { id?: string; name: string; y: number; h: number; index: number }
export interface Layout {
  bands: Band[]
  /** position relative to the lane (or the canvas, with no lanes) */
  rel: Map<string, Point>
  /** canvas position of the top-left corner */
  at: Map<string, Point>
  width: number
  height: number
  /** blocks that are not the usual size: a group is a frame around its members */
  size: Map<string, { w: number; h: number }>
  /** blocks of a kind that grows to fit its text: their size, from the top-left corner they already have */
  grow: Map<string, { w: number; h: number }>
}

/** How many lines a name takes at a text size, in a space this wide. */
export function wrapLines(text: string, size: number, width: number): number {
  const room = Math.max(1, Math.floor(width / (size * 0.55)))
  let count = 1
  let used = 0
  for (const word of text.split(/\s+/)) {
    const need = used ? used + 1 + word.length : word.length
    if (need <= room) used = need
    else {
      if (used) count++
      count += Math.ceil(word.length / room) - 1
      used = word.length % room || room
    }
  }
  return count
}

/** The text size growing blocks are made for. Slightly roomy when the diagram's own size is smaller. */
export const GROW_TEXT = 14

/** The smallest block, no more than about twice the usual width, that shows the whole name. Never smaller than the usual block. */
export function grownSize(label: string, diamond: boolean, detail: boolean): { w: number; h: number } {
  const pad = diamond ? 56 : 16
  const tall = (w: number) => Math.ceil(wrapLines(label || ' ', GROW_TEXT, w - pad) * GROW_TEXT * 1.25 + (diamond ? 22 : 12) + (detail ? 14 : 0))
  let best = { w: NODE_W, h: Math.max(NODE_H, tall(NODE_W)) }
  for (let w = NODE_W; w <= NODE_W * 2; w += 12) {
    const h = Math.max(NODE_H, tall(w), diamond ? Math.round(w * 0.46) : 0)
    best = { w, h }
    // wide enough once the block is no taller than a little over the usual height
    if (h <= NODE_H * 1.3) break
  }
  return best
}

/**
 * Neatens blocks where they are: brings nearly level ones level (so the line between them is straight), pushes apart
 * any too close for lines to pass, and closes up empty stretches. What was left of or above what stays so.
 */
export function neaten(points: Point[], level = 9): void {
  const close = (k: 'x' | 'y', most: number) => {
    let was = -Infinity
    let now = 0
    let first = 0
    for (const p of [...points].sort((a, b) => a[k] - b[k])) {
      if (was === -Infinity) first = now = p[k]
      else {
        const step = p[k] - was
        now += step < level ? 0 : Math.min(step, most)
      }
      was = p[k]
      p[k] = now
    }
    return first
  }
  close('x', NODE_W + 96)
  close('y', NODE_H + 72)
  // room for a few lines, side by side, between any two blocks
  const gapX = 60
  const gapY = 52
  for (let pass = 0; pass < 300; pass++) {
    let moved = false
    for (let i = 0; i < points.length; i++) {
      for (let j = i + 1; j < points.length; j++) {
        const a = points[i]!
        const b = points[j]!
        const overX = NODE_W + gapX - Math.abs(b.x - a.x)
        const overY = NODE_H + gapY - Math.abs(b.y - a.y)
        if (overX <= 0.5 || overY <= 0.5) continue
        moved = true
        if (overX / NODE_W < overY / NODE_H) {
          const d = ((b.x >= a.x ? 1 : -1) * overX) / 2
          a.x -= d
          b.x += d
        } else {
          const d = ((b.y >= a.y ? 1 : -1) * overY) / 2
          a.y -= d
          b.y += d
        }
      }
    }
    if (!moved) break
  }
}

/** Column of each step: longest path from a start, ignoring edges that close a loop. */
export function columns(file: ProcessFile): Map<string, number> {
  const next = new Map<string, string[]>(file.nodes.map((n) => [n.id, []]))
  for (const e of file.edges) next.get(e.source)?.push(e.target)
  const state = new Map<string, 'open' | 'done'>()
  const loops = new Set<string>()
  const order: string[] = []
  // Start the search at the start steps, then at steps nothing links to, so the loop that gets
  // cut is the one that goes back to an earlier step whatever order the file lists them in.
  const hasIn = new Set(file.edges.map((e) => e.target))
  const roots = [
    ...file.nodes.filter((n) => n.type === 'start'),
    ...file.nodes.filter((n) => n.type !== 'start' && !hasIn.has(n.id)),
    ...file.nodes.filter((n) => n.type !== 'start' && hasIn.has(n.id)),
  ]
  // iterative depth-first search so very long processes cannot overflow the stack
  for (const root of roots) {
    if (state.has(root.id)) continue
    const stack: { id: string; i: number }[] = [{ id: root.id, i: 0 }]
    state.set(root.id, 'open')
    while (stack.length) {
      const top = stack[stack.length - 1]
      const out = next.get(top.id) ?? []
      if (top.i < out.length) {
        const t = out[top.i++]
        if (state.get(t) === 'open') loops.add(`${top.id}>${t}`)
        else if (!state.has(t) && next.has(t)) {
          state.set(t, 'open')
          stack.push({ id: t, i: 0 })
        }
      } else {
        state.set(top.id, 'done')
        order.unshift(top.id)
        stack.pop()
      }
    }
  }
  const col = new Map(file.nodes.map((n) => [n.id, 0]))
  for (const id of order) {
    for (const t of next.get(id) ?? []) {
      if (!loops.has(`${id}>${t}`) && col.has(t)) col.set(t, Math.max(col.get(t)!, col.get(id)! + 1))
    }
  }
  return col
}

export function layout(file: ProcessFile): Layout {
  const lanes = file.lanes ?? []
  const hasLanes = lanes.length > 0
  const laneAt = new Map(lanes.map((l, i) => [l.id, i]))
  const bandOf = (n: Step) => (hasLanes ? (n.lane !== undefined && laneAt.has(n.lane) ? laneAt.get(n.lane)! : lanes.length) : 0)
  const col = columns(file)
  // with no links at all (a list of records, say) there is no order to follow: fill each lane a few across
  if (!file.edges.length) {
    const placed: number[] = []
    for (const n of file.nodes) {
      const b = bandOf(n)
      col.set(n.id, (placed[b] ?? 0) % 5)
      placed[b] = (placed[b] ?? 0) + 1
    }
  }

  // steps without a stored position take the next free row in their lane and column
  const used = new Map<string, number>()
  const slot = new Map<string, number>()
  const rows: number[] = []
  for (const n of file.nodes) {
    if (n.position) continue
    const b = bandOf(n)
    const key = `${b}:${col.get(n.id)}`
    const s = used.get(key) ?? 0
    used.set(key, s + 1)
    slot.set(n.id, s)
    rows[b] = Math.max(rows[b] ?? 1, s + 1)
  }
  const rel = new Map<string, Point>()
  for (const n of file.nodes) {
    if (n.position) {
      rel.set(n.id, n.position)
      continue
    }
    const b = bandOf(n)
    const s = slot.get(n.id) ?? 0
    const many = (rows[b] ?? 1) > 1
    const y = hasLanes ? (many ? LANE_PAD + s * (NODE_H + GAP) : (LANE_H - NODE_H) / 2) : PAD + s * (NODE_H + GAP)
    rel.set(n.id, { x: PAD + (col.get(n.id) ?? 0) * COL_W, y })
  }

  // blocks that grow need lanes tall enough for them
  const growH = new Map<string, number>()
  if (file.legend?.some((l) => l.grow)) {
    for (const n of file.nodes) {
      if (n.metadata?.kind === 'group' || !n.label) continue
      const entry = entryFor(file, n)
      if (entry >= 0 && file.legend![entry]?.grow) growH.set(n.id, grownSize(n.label, drawnShape(n) === 'decision', !!n.raci || n.type === 'document').h)
    }
  }
  const bands: Band[] = []
  if (hasLanes) {
    const count = lanes.length + (file.nodes.some((n) => bandOf(n) === lanes.length) ? 1 : 0)
    const heights: number[] = Array(count).fill(LANE_H)
    for (const n of file.nodes) heights[bandOf(n)] = Math.max(heights[bandOf(n)], rel.get(n.id)!.y + (growH.get(n.id) ?? NODE_H) + LANE_PAD)
    let y = 0
    for (let i = 0; i < count; i++) {
      bands.push({ id: lanes[i]?.id, name: lanes[i]?.name ?? 'No lane', y, h: heights[i], index: i })
      y += heights[i]
    }
  }
  const at = new Map<string, Point>()
  for (const n of file.nodes) {
    const r = rel.get(n.id)!
    at.set(n.id, hasLanes ? { x: LABEL_W + r.x, y: bands[bandOf(n)].y + r.y } : r)
  }
  const size = new Map<string, { w: number; h: number }>()
  for (const g of file.nodes) {
    if (g.metadata?.kind !== 'group') continue
    const members = file.nodes.filter((n) => n.metadata?.group === g.id).map((n) => at.get(n.id)!)
    if (!members.length) continue
    const x = Math.min(...members.map((p) => p.x)) - 14
    const y = Math.min(...members.map((p) => p.y)) - 24
    at.set(g.id, { x, y })
    size.set(g.id, { w: Math.max(...members.map((p) => p.x)) + NODE_W + 14 - x, h: Math.max(...members.map((p) => p.y)) + NODE_H + 14 - y })
  }
  const grow = new Map<string, { w: number; h: number }>()
  if (file.legend?.some((l) => l.grow)) {
    file.nodes.forEach((n) => {
      if (n.metadata?.kind === 'group' || !n.label) return
      const entry = entryFor(file, n)
      if (entry < 0 || !file.legend![entry]?.grow) return
      const g = grownSize(n.label, drawnShape(n) === 'decision', !!n.raci || n.type === 'document')
      if (g.w > NODE_W || g.h > NODE_H) grow.set(n.id, g)
    })
  }
  const right = Math.max(0, ...[...at].map(([id, p]) => p.x + (grow.get(id)?.w ?? NODE_W) - NODE_W))
  const bottom = Math.max(0, ...[...at.values()].map((p) => p.y))
  const height = hasLanes ? bands[bands.length - 1].y + bands[bands.length - 1].h : bottom + NODE_H + PAD * 2
  return { bands, rel, at, size, grow, width: Math.max(600, right + NODE_W + 40), height }
}

/** The band a canvas y coordinate falls in (clamped to the first or last band). */
export function bandAt(l: Layout, y: number): Band | undefined {
  if (!l.bands.length) return undefined
  if (y < 0) return l.bands[0]
  return l.bands.find((b) => y >= b.y && y < b.y + b.h) ?? l.bands[l.bands.length - 1]
}

/** Which sides an edge leaves and enters by. Forward edges run right to left; others loop over or down. */
export function sides(src: Point, tgt: Point): { from: 'l' | 'r' | 't' | 'b'; to: 'l' | 'r' | 't' | 'b' } {
  if (tgt.x >= src.x + NODE_W - 4) return { from: 'r', to: 'l' }
  if (tgt.x + NODE_W <= src.x + 4) return { from: 't', to: 't' }
  return tgt.y >= src.y ? { from: 'b', to: 't' } : { from: 't', to: 'b' }
}
