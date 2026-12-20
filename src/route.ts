// Draws the lines: right angles that go round blocks, keep apart from each other, and never come into a block on the
// same spot another line leaves from.
import { NODE_H, NODE_W, layout } from './layout'
import { drawnShape, type Point, type ProcessFile } from './types'

type Side = 'l' | 'r' | 't' | 'b'
interface Box { x: number; y: number; w: number; h: number; diamond: boolean; frame: boolean }
interface Line { id: string; from: string; to: string; a: Side; b: Side; start: Point; end: Point }

const STUB = 18 // how far a line runs straight out of a block before it may turn
const CLEAR = 9 // how close a line may pass to a block
const STEP = 12 // the grid the lines run on
const NEAR = 11 // lines closer than this count as crowding each other
const TURN = 30
const CROSS = 250
const PASSES = 4
const SHARE = 16 // between two ways equally short, the side with fewer lines on it
const SIDES: Side[] = ['l', 'r', 't', 'b']

const NORMAL: Record<Side, Point> = { l: { x: -1, y: 0 }, r: { x: 1, y: 0 }, t: { x: 0, y: -1 }, b: { x: 0, y: 1 } }
// directions: 0 right, 1 down, 2 left, 3 up
const DIR: Record<Side, number> = { r: 0, b: 1, l: 2, t: 3 }

const centre = (b: Box): Point => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 })

/** The middle of one side of a block. */
function middleOf(box: Box, side: Side): Point {
  const c = centre(box)
  return {
    x: Math.round(side === 'l' ? box.x : side === 'r' ? box.x + box.w : c.x),
    y: Math.round(side === 't' ? box.y : side === 'b' ? box.y + box.h : c.y),
  }
}

/** The exact spot each line leaves and enters by: several lines on one side are spread along it. */
function ports(boxes: Map<string, Box>, lines: Line[]): void {
  // in the order of where they are heading, so that they do not cross on the way out
  const sides = new Map<string, { line: Line; end: 'start' | 'end'; other: Box }[]>()
  for (const line of lines) {
    const add = (key: string, end: 'start' | 'end', other: string) => (sides.get(key) ?? sides.set(key, []).get(key)!).push({ line, end, other: boxes.get(other)! })
    add(`${line.from}:${line.a}`, 'start', line.to)
    add(`${line.to}:${line.b}`, 'end', line.from)
  }
  for (const [key, list] of sides) {
    const cut = key.lastIndexOf(':')
    const box = boxes.get(key.slice(0, cut))!
    const side = key.slice(cut + 1) as Side
    const along = side === 't' || side === 'b' ? 'x' : 'y'
    list.sort((m, n) => centre(m.other)[along] - centre(n.other)[along])
    const room = along === 'x' ? box.w : box.h
    const gap = list.length > 1 ? Math.min(22, (room * 0.7) / (list.length - 1)) : 0
    list.forEach((item, i) => {
      // a diamond only has its points to join to
      const shift = box.diamond ? 0 : (i - (list.length - 1) / 2) * gap
      const p = middleOf(box, side)
      p[along] = Math.round(p[along] + shift)
      item.line[item.end] = p
    })
  }
}

const stubOf = (p: Point, s: Side): Point => ({ x: p.x + NORMAL[s].x * STUB, y: p.y + NORMAL[s].y * STUB })

/** Grid lines: an even spacing, plus exactly the coordinates the lines must start and end on. */
function axis(low: number, high: number, must: number[]): number[] {
  const exact = [...new Set(must)].sort((a, b) => a - b)
  const all = [...exact]
  let k = 0
  for (let v = Math.floor(low / STEP) * STEP; v <= high; v += STEP) {
    while (k < exact.length && exact[k]! < v - 5) k++
    if (k >= exact.length || Math.abs(exact[k]! - v) > 5) all.push(v)
  }
  return all.sort((a, b) => a - b)
}

class Heap {
  private keys: number[] = []
  private values: number[] = []
  get size() { return this.keys.length }
  get top() { return this.keys[0]! }
  push(key: number, value: number) {
    let i = this.keys.length
    while (i > 0) {
      const up = (i - 1) >> 1
      if (this.keys[up]! <= key) break
      this.keys[i] = this.keys[up]!
      this.values[i] = this.values[up]!
      i = up
    }
    this.keys[i] = key
    this.values[i] = value
  }
  pop(): number {
    const top = this.values[0]!
    const key = this.keys.pop()!
    const value = this.values.pop()!
    const n = this.keys.length
    if (n) {
      let i = 0
      for (;;) {
        let c = i * 2 + 1
        if (c >= n) break
        if (c + 1 < n && this.keys[c + 1]! < this.keys[c]!) c++
        if (this.keys[c]! >= key) break
        this.keys[i] = this.keys[c]!
        this.values[i] = this.values[c]!
        i = c
      }
      this.keys[i] = key
      this.values[i] = value
    }
    return top
  }
}

interface Way { side: Side; stub: Point }

/** The grid the lines run on, with what is already drawn on it. */
function gridOf(boxes: Box[], musts: Point[]) {
  const xs = axis(Math.min(...boxes.map((b) => b.x)) - 80, Math.max(...boxes.map((b) => b.x + b.w)) + 80, musts.map((p) => p.x))
  const ys = axis(Math.min(...boxes.map((b) => b.y)) - 80, Math.max(...boxes.map((b) => b.y + b.h)) + 80, musts.map((p) => p.y))
  const W = xs.length
  const H = ys.length
  const xi = new Map(xs.map((v, i) => [v, i]))
  const yi = new Map(ys.map((v, i) => [v, i]))
  const blocked = new Uint8Array(W * H)
  for (const b of boxes) {
    if (b.frame) continue
    for (let j = 0; j < H; j++) {
      if (ys[j]! <= b.y - CLEAR || ys[j]! >= b.y + b.h + CLEAR) continue
      for (let i = 0; i < W; i++) if (xs[i]! > b.x - CLEAR && xs[i]! < b.x + b.w + CLEAR) blocked[j * W + i] = 1
    }
  }
  // which stretches of the grid already carry a line: flat[v] leaves v to the right, tall[v] leaves it downwards
  const flat = new Uint8Array(W * H)
  const tall = new Uint8Array(W * H)
  const crowded = (used: Uint8Array, at: number, along: number[], index: number, stride: number) => {
    let cost = used[at] ? 6 : 0
    for (const dir of [-1, 1]) {
      for (let k = index + dir; k >= 0 && k < along.length && Math.abs(along[k]! - along[index]!) < NEAR; k += dir) if (used[at + (k - index) * stride]) cost += 5
    }
    return cost
  }
  const best = new Float64Array(W * H * 4)
  const from = new Int32Array(W * H * 4)
  const vertex = (p: Point) => yi.get(p.y)! * W + xi.get(p.x)!
  // the stretches each line took, so that it can be lifted out and traced again once all the others are down
  const taken = new Map<string, [Uint8Array, number][]>()

  return {
    free: (p: Point) => !blocked[vertex(p)],
    lift(id: string) {
      for (const [used, at] of taken.get(id) ?? []) used[at]!--
      taken.delete(id)
    },
    /** The cheapest path from any of the ways out to any of the ways in, towards the block `to`. */
    trace(id: string, outs: (Way & { extra: number })[], ins: (Way & { extra: number })[], to: Box): { a: Side; b: Side; path: Point[] } | undefined {
      best.fill(Infinity)
      const heap = new Heap()
      const ahead = (i: number, j: number) => Math.max(to.x - xs[i]!, 0, xs[i]! - to.x - to.w) + Math.max(to.y - ys[j]!, 0, ys[j]! - to.y - to.h)
      const starts = new Map<number, Side>()
      for (const way of outs) {
        const v = vertex(way.stub)
        const state = v * 4 + DIR[way.side]
        if (way.extra >= best[state]!) continue
        best[state] = way.extra
        from[state] = -1
        starts.set(state, way.side)
        heap.push(way.extra + ahead(v % W, (v / W) | 0), state)
      }
      const goals = new Map<number, (Way & { extra: number })[]>()
      for (const way of ins) (goals.get(vertex(way.stub)) ?? goals.set(vertex(way.stub), []).get(vertex(way.stub))!).push(way)
      let found = -1
      let total = Infinity
      let into: Side = 'l'
      while (heap.size) {
        if (heap.top >= total) break
        const state = heap.pop()
        const v = state >> 2
        const dir = state & 3
        const sofar = best[state]!
        for (const way of goals.get(v) ?? []) {
          const arrive = (DIR[way.side] + 2) % 4
          // the last stretch cannot double back on the one before it
          const cost = sofar + way.extra + (dir === arrive ? 0 : dir === DIR[way.side] ? Infinity : TURN * 2)
          if (cost < total) (total = cost), (found = state), (into = way.side)
        }
        const i = v % W
        const j = (v / W) | 0
        for (let d = 0; d < 4; d++) {
          if (d === (dir + 2) % 4) continue
          const ni = i + (d === 0 ? 1 : d === 2 ? -1 : 0)
          const nj = j + (d === 1 ? 1 : d === 3 ? -1 : 0)
          if (ni < 0 || nj < 0 || ni >= W || nj >= H) continue
          const n = nj * W + ni
          if (blocked[n] && !goals.has(n)) continue
          const level = d === 0 || d === 2
          const length = level ? Math.abs(xs[ni]! - xs[i]!) : Math.abs(ys[nj]! - ys[j]!)
          const seg = d === 0 || d === 1 ? v : n
          let cost = length * (1 + (level ? crowded(flat, seg, ys, j, W) : crowded(tall, seg, xs, i, 1)))
          if (d !== dir) cost += TURN
          // passing over a line that runs the other way
          if (!goals.has(n) && (level ? tall[n] && tall[n - W] : flat[n] && flat[n - 1])) cost += CROSS
          const next = n * 4 + d
          if (sofar + cost >= best[next]!) continue
          best[next] = sofar + cost
          from[next] = state
          heap.push(sofar + cost + ahead(ni, nj), next)
        }
      }
      if (found < 0) return undefined
      const path: Point[] = []
      const mine: [Uint8Array, number][] = []
      let first = found
      for (let state = found; state >= 0; state = from[state]!) {
        first = state
        const v = state >> 2
        path.push({ x: xs[v % W]!, y: ys[(v / W) | 0]! })
        const prior = from[state]!
        if (prior >= 0) {
          const u = prior >> 2
          const low = Math.min(u, v)
          const used = Math.abs(u - v) === 1 ? flat : tall
          used[low]!++
          mine.push([used, low])
        }
      }
      taken.set(id, mine)
      return { a: starts.get(first)!, b: into, path: path.reverse() }
    },
  }
}

/** The corners of each line, from the edge of one block to the edge of the next. */
export function routes(file: ProcessFile): Map<string, Point[]> {
  const L = layout(file)
  const boxes = new Map<string, Box>(file.nodes.map((n) => {
    const p = L.at.get(n.id)!
    const f = L.size.get(n.id)
    const g = L.grow.get(n.id)
    return [n.id, { x: p.x, y: p.y, w: f?.w ?? g?.w ?? NODE_W, h: f?.h ?? g?.h ?? NODE_H, diamond: drawnShape(n) === 'decision', frame: !!f }]
  }))
  const out = new Map<string, Point[]>()
  const span = (e: { source: string; target: string }) => {
    const p = centre(boxes.get(e.source)!)
    const q = centre(boxes.get(e.target)!)
    return Math.abs(p.x - q.x) + Math.abs(p.y - q.y)
  }
  const drawn = file.edges.filter((e) => boxes.has(e.source) && boxes.has(e.target) && e.source !== e.target)
  for (const e of drawn) if (viaOf(e)) out.set(e.id, through(boxes.get(e.source)!, viaOf(e)!, boxes.get(e.target)!))
  // short lines first: they have the least choice
  const edges = drawn.filter((e) => !viaOf(e)).sort((m, n) => span(m) - span(n))
  if (!edges.length) return out
  const all = [...boxes.values()]

  // First every side of both blocks is open, and the path that comes out cheapest says which two to use:
  // the near side, unless getting there means crowding or crossing other lines.
  const open = gridOf(all, all.flatMap((b) => SIDES.map((s) => stubOf(middleOf(b, s), s))))
  const use = new Map<string, { in: number; out: number }>()
  const at = (block: string, side: Side) => use.get(`${block}:${side}`) ?? use.set(`${block}:${side}`, { in: 0, out: 0 }).get(`${block}:${side}`)!
  const chosen = new Map<string, Line>()
  for (let pass = 0; pass < 4; pass++) for (const e of edges) {
    const old = chosen.get(e.id)
    if (old) (at(old.from, old.a).out--, at(old.to, old.b).in--, open.lift(e.id))
    // one side of a block is for coming in or for going out, as long as there is a side left to use
    const ways = (block: string, mine: 'in' | 'out') => {
      const box = boxes.get(block)!
      const every = SIDES.map((side) => ({ side, stub: stubOf(middleOf(box, side), side), extra: SHARE * at(block, side)[mine] }))
      const clear = every.filter((w) => open.free(w.stub))
      const fit = (clear.length ? clear : every).filter((w) => !at(block, w.side)[mine === 'in' ? 'out' : 'in'])
      return fit.length ? fit : clear.length ? clear : every
    }
    const got = open.trace(e.id, ways(e.source, 'out'), ways(e.target, 'in'), boxes.get(e.target)!)
    const line: Line = { id: e.id, from: e.source, to: e.target, a: got?.a ?? 'r', b: got?.b ?? 'l', start: { x: 0, y: 0 }, end: { x: 0, y: 0 } }
    chosen.set(e.id, line)
    at(line.from, line.a).out++
    at(line.to, line.b).in++
  }

  // then, with the lines of each side spread along it, they are traced for good
  const lines = [...chosen.values()]
  ports(boxes, lines)
  const grid = gridOf(all, lines.flatMap((l) => [stubOf(l.start, l.a), stubOf(l.end, l.b)]))
  for (let pass = 0; pass < PASSES; pass++) for (const line of lines) {
    grid.lift(line.id)
    const s = stubOf(line.start, line.a)
    const t = stubOf(line.end, line.b)
    const got = grid.trace(line.id, [{ side: line.a, stub: s, extra: 0 }], [{ side: line.b, stub: t, extra: 0 }], boxes.get(line.to)!)
    out.set(line.id, simplify([line.start, ...(got?.path ?? [s, { x: s.x, y: t.y }, t]), line.end]))
  }
  return out
}

/** The corners someone has put a line through, if they have. */
export const viaOf = (e: { metadata?: Record<string, unknown> }): Point[] | undefined => {
  const via = e.metadata?.via
  return Array.isArray(via) && via.length && via.every((p) => typeof p?.x === 'number' && typeof p?.y === 'number') ? (via as Point[]) : undefined
}

/** Where a line meets a block when its next corner is at `to`: on the facing side, straight across where it can be. */
function meet(box: Box, to: Point): { at: Point; side: Side } {
  const c = centre(box)
  const level = to.y >= box.y + 6 && to.y <= box.y + box.h - 6
  const side: Side = to.x > box.x + box.w && (level || to.y >= box.y && to.y <= box.y + box.h) ? 'r'
    : to.x < box.x && to.y >= box.y && to.y <= box.y + box.h ? 'l'
    : to.y < box.y ? 't' : to.y > box.y + box.h ? 'b' : to.x > c.x ? 'r' : 'l'
  const at = middleOf(box, side)
  if (!box.diamond) {
    if ((side === 'l' || side === 'r') && level) at.y = to.y
    if ((side === 't' || side === 'b') && to.x >= box.x + 10 && to.x <= box.x + box.w - 10) at.x = to.x
  }
  return { at, side }
}

/** A right-angled line from one block to the other through the given corners. */
function through(a: Box, via: Point[], b: Box): Point[] {
  const from = meet(a, via[0]!)
  const into = meet(b, via[via.length - 1]!)
  const stops = [from.at, ...via, into.at]
  const out: Point[] = [from.at]
  for (let i = 1; i < stops.length; i++) {
    const p = stops[i - 1]!
    const q = stops[i]!
    if (p.x !== q.x && p.y !== q.y) {
      // leave and arrive square to the block's side
      const acrossFirst = i === stops.length - 1 ? into.side === 't' || into.side === 'b' : i > 1 || from.side === 'l' || from.side === 'r'
      out.push(acrossFirst ? { x: q.x, y: p.y } : { x: p.x, y: q.y })
    }
    out.push(q)
  }
  return simplify(out)
}

/** The line after one of its corners is dragged to `to`: the corners beside it follow, to keep the angles square. */
export function dragCorner(points: Point[], i: number, to: Point): Point[] {
  const next = points.map((p) => ({ ...p }))
  const last = points.length - 1
  for (const k of [i - 1, i + 1]) {
    if (k <= 0 || k >= last) continue
    if (points[k]!.y === points[i]!.y) next[k]!.y = to.y
    else if (points[k]!.x === points[i]!.x) next[k]!.x = to.x
  }
  next[i] = { ...to }
  return next.slice(1, last)
}

/** The line after the stretch from corner i to i + 1 is dragged sideways through `to`. */
export function dragStretch(points: Point[], i: number, to: Point): Point[] {
  const next = points.map((p) => ({ ...p }))
  const last = points.length - 1
  const a = points[i]!
  const b = points[i + 1]!
  const level = a.y === b.y
  const move = (p: Point) => (level ? { x: p.x, y: to.y } : { x: to.x, y: p.y })
  next[i] = move(a)
  next[i + 1] = move(b)
  const via = next.slice(1, last)
  // the ends stay on their blocks: a stretch that touches one gets a new corner there
  const step = (end: Point, toward: Point) => ({ x: end.x + Math.sign(toward.x - end.x) * Math.min(STUB, Math.abs(toward.x - end.x) / 2), y: end.y + Math.sign(toward.y - end.y) * Math.min(STUB, Math.abs(toward.y - end.y) / 2) })
  if (i === 0) via.unshift(move(step(a, b)))
  if (i + 1 === last) via.push(move(step(b, a)))
  return via
}

export const tidyVia = (points: Point[]): Point[] => simplify(points)

function simplify(points: Point[]): Point[] {
  const out: Point[] = []
  for (const p of points) {
    const a = out[out.length - 2]
    const b = out[out.length - 1]
    if (b && b.x === p.x && b.y === p.y) continue
    if (a && b && ((a.x === b.x && b.x === p.x) || (a.y === b.y && b.y === p.y))) out[out.length - 1] = p
    else out.push(p)
  }
  return out
}

const HOP = 6

/** Where lines cross, the level one hops over: the crossing points on each line that has any. */
export function hopsOf(lines: Map<string, Point[]>): Map<string, Point[]> {
  const upright = [...lines].flatMap(([id, p]) => p.slice(1).flatMap((b, i) => (p[i]!.x === b.x ? [{ id, x: b.x, low: Math.min(p[i]!.y, b.y), high: Math.max(p[i]!.y, b.y) }] : [])))
  const out = new Map<string, Point[]>()
  for (const [id, p] of lines) {
    for (let i = 1; i < p.length; i++) {
      const a = p[i - 1]!
      const b = p[i]!
      if (a.y !== b.y) continue
      // not where the line turns, and not where the other one only meets it
      for (const u of upright) {
        if (u.id === id || u.x <= Math.min(a.x, b.x) + HOP + 3 || u.x >= Math.max(a.x, b.x) - HOP - 3 || a.y <= u.low + 2 || a.y >= u.high - 2) continue
        ;(out.get(id) ?? out.set(id, []).get(id)!).push({ x: u.x, y: a.y })
      }
    }
  }
  return out
}

/** The level stretch from a to b, with a bump over each crossing on it. */
function bumps(a: Point, b: Point, hops: Point[]): string {
  const way = Math.sign(b.x - a.x)
  let d = ''
  let done = -Infinity
  for (const h of hops.filter((h) => h.y === a.y && (h.x - a.x) * way > 0 && (b.x - h.x) * way > 0).sort((m, n) => (m.x - n.x) * way)) {
    // lines side by side are cleared with one bump each, unless there is no room between
    if ((h.x - done) * way < HOP && done !== -Infinity) continue
    d += ` L ${h.x - way * HOP} ${a.y} A ${HOP} ${HOP} 0 0 ${way > 0 ? 1 : 0} ${h.x + way * HOP} ${a.y}`
    done = h.x + way * HOP
  }
  return d
}

/** An SVG path through the corners, rounded, and where its label goes: the middle of the longest stretch. */
export function pathOf(points: Point[], radius = 7, hops: Point[] = []): { d: string; mid: Point } {
  let d = `M ${points[0]!.x} ${points[0]!.y}`
  let mid = points[0]!
  let longest = -1
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!
    const b = points[i]!
    const c = points[i + 1]
    const size = Math.abs(a.x - b.x) + Math.abs(a.y - b.y)
    if (size > longest) (longest = size), (mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })
    if (a.y === b.y) d += bumps(a, b, hops)
    if (!c) {
      d += ` L ${b.x} ${b.y}`
      continue
    }
    const r = Math.min(radius, size / 2, (Math.abs(b.x - c.x) + Math.abs(b.y - c.y)) / 2)
    d += ` L ${b.x - Math.sign(b.x - a.x) * r} ${b.y - Math.sign(b.y - a.y) * r} Q ${b.x} ${b.y} ${b.x + Math.sign(c.x - b.x) * r} ${b.y + Math.sign(c.y - b.y) * r}`
  }
  return { d, mid }
}
