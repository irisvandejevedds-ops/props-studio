import { shownLegend } from '../legend'
// Visio drawings (.vsdx). A .vsdx is a zip of XML parts. Reading takes the steps, connectors and swimlanes of a
// flowchart, what is in each shape's Shape Data and its hyperlinks. Writing makes a drawing that can be opened and edited
// in Visio, with the change-log notes as comments on the shapes they are about.
// Nothing here needs a browser, so the tests run it as it is.
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { platformLabel, platformOf, titleFromAddress } from '../attachments'
import type { ExportNote } from '../changelog'
import { NODE_H, NODE_W, layout, sides } from '../layout'
import { ID_PATTERN, slug, tidy, uniqueId } from '../model'
import { lookOf, type Access, type Attachment, type Lane, type LegendItem, type Letter, type Link, type Point, type ProcessFile, type ProcessRef, type Raci, type Role, type ShapeKind, type Step } from '../types'
import type { ImportResult } from './csv'
import { kid, kids, parseXml, type XNode } from './xml'

export const VSDX_MIME = 'application/vnd.ms-visio.drawing'
/** A drawing this can read (.vsdx, or the macro-enabled .vsdm: the same package). */
export const isVisioName = (name: string) => /\.(vsdx|vsdm)$/i.test(name)
/** The older binary formats, which need Visio itself to convert them. */
export const isOldVisioName = (name: string) => /\.(vsd|vss|vst)$/i.test(name)

// ---- reading ----

const collapse = (s: string) => s.replace(/\s+/g, ' ').trim()
const num = (v: string | undefined, fallback = 0) => {
  const n = v === undefined || v === '' ? NaN : Number(v)
  return Number.isFinite(n) ? n : fallback
}
const cellsOf = (n: XNode) => {
  const out: Record<string, string> = {}
  for (const c of kids(n, 'Cell')) if (c.attrs.N) out[c.attrs.N] = c.attrs.V ?? ''
  return out
}

export interface VShape {
  id: string
  /** the master's name, or the shape's own when it has none */
  name: string
  group: boolean
  parent?: VShape
  /** the box on the page, in inches, y upwards */
  x: number
  y: number
  w: number
  h: number
  text: string
  cells: Record<string, string>
  /** Shape Data: label -> value */
  data: Record<string, string>
  /** the shape's hyperlinks that go somewhere (a jump to another page of the drawing has no address) */
  links: { title: string; url: string }[]
  outline: { t: string; x: number; y: number }[]
}
export interface VConnect { line: string; cell: string; to: string }

function readPage(xml: string, masters: Map<string, string>): { shapes: VShape[]; connects: VConnect[] } {
  const root = parseXml(xml).children[0]
  const shapes: VShape[] = []
  // a shape inside a group is placed in the group's own coordinates, so each level adds its corner
  const walk = (list: XNode | undefined, ox: number, oy: number, parent?: VShape) => {
    for (const s of kids(list, 'Shape')) {
      const c = cellsOf(s)
      const w = num(c.Width)
      const h = num(c.Height)
      const left = ox + num(c.PinX) - num(c.LocPinX, w / 2)
      const bottom = oy + num(c.PinY) - num(c.LocPinY, h / 2)
      // a shape turned a quarter turn covers the box the other way round
      const turned = Math.abs(Math.sin(num(c.Angle))) > 0.7
      const [bw, bh] = turned ? [h, w] : [w, h]
      const data: Record<string, string> = {}
      for (const sec of kids(s, 'Section')) {
        if (sec.attrs.N !== 'Property') continue
        for (const row of kids(sec, 'Row')) {
          const rc = cellsOf(row)
          const label = collapse(rc.Label || row.attrs.N || '')
          const value = collapse(rc.Value ?? '')
          if (label && value) data[label] = value
        }
      }
      const links: VShape['links'] = []
      for (const sec of kids(s, 'Section')) {
        if (sec.attrs.N !== 'Hyperlink') continue
        for (const row of kids(sec, 'Row')) {
          if (row.attrs.Del === '1') continue
          const rc = cellsOf(row)
          const address = collapse(rc.Address ?? '')
          const sub = collapse(rc.SubAddress ?? '')
          if (address) links.push({ title: collapse(rc.Description ?? ''), url: sub ? `${address}#${sub}` : address })
        }
      }
      const geometry = kids(s, 'Section').find((x) => x.attrs.N === 'Geometry')
      const shape: VShape = {
        id: s.attrs.ID ?? '',
        name: masters.get(s.attrs.Master ?? '') || s.attrs.NameU || s.attrs.Name || '',
        group: s.attrs.Type === 'Group',
        parent,
        x: left + w / 2 - bw / 2,
        y: bottom + h / 2 - bh / 2,
        w: bw,
        h: bh,
        text: collapse(kid(s, 'Text')?.text ?? ''),
        cells: c,
        data,
        links,
        // Visio writes some outlines as fractions of the box (RelMoveTo, RelLineTo); rows marked Del were removed
        outline: kids(geometry, 'Row')
          .filter((r) => r.attrs.Del !== '1')
          .map((r) => {
            const rc = cellsOf(r)
            const rel = /^Rel/.test(r.attrs.T ?? '')
            return { t: (r.attrs.T ?? '').replace(/^Rel/, ''), x: num(rc.X, NaN) * (rel ? w : 1), y: num(rc.Y, NaN) * (rel ? h : 1) }
          }),
      }
      shapes.push(shape)
      walk(kid(s, 'Shapes'), left, bottom, shape)
    }
  }
  walk(kid(root, 'Shapes'), 0, 0)
  const connects = kids(kid(root, 'Connects'), 'Connect').map((c) => ({ line: c.attrs.FromSheet ?? '', cell: c.attrs.FromCell ?? '', to: c.attrs.ToSheet ?? '' }))
  return { shapes, connects }
}

export type Kind = 'lane' | 'line' | 'skip' | 'task' | 'decision' | 'start' | 'end' | 'terminator' | 'document' | 'process'

/** What a shape is, from its master's name (Process, Decision, Swimlane...) and, failing that, its outline. */
export function classify(s: VShape): Kind {
  const n = s.name.toLowerCase()
  if ('BeginX' in s.cells || 'EndX' in s.cells || /connector/.test(n)) return 'line'
  if (/swim\s*lane|^lane\b|function band/.test(n) && !/list|separator/.test(n)) return 'lane'
  if (/separator|phase|swim\s*lane\s*list|cross-?\s*functional|^title|^header|border|background|callout|annotation|legend|watermark|^text\b|^comment|page (number|title)/.test(n)) return 'skip'
  if (/decision|diamond|gateway/.test(n)) return 'decision'
  if (/start\s*\/\s*end|terminator|oval|ellipse|^terminal/.test(n)) return 'terminator'
  if (/^(multi-?\s*)?documents?\b/.test(n)) return 'document'
  if (/^(sub-?\s*process|predefined process)/.test(n)) return 'process'
  if (/^(start|begin|trigger)/.test(n)) return 'start'
  if (/^(end|stop|finish)\b/.test(n)) return 'end'
  if (s.group && !s.text) return 'skip'
  if (!/^(sheet|shape)?[\s.\d]*$/.test(n)) return 'task'
  // nothing to go by but the outline: a diamond, or an outline with curves
  const pts = s.outline.filter((r) => /^(MoveTo|LineTo)$/.test(r.t) && Number.isFinite(r.x) && Number.isFinite(r.y) && s.w > 0 && s.h > 0)
  const mid = (p: { x: number; y: number }) => Math.abs(p.x / s.w - 0.5) < 0.03 || Math.abs(p.y / s.h - 0.5) < 0.03
  if (pts.length >= 4 && new Set(pts.map((p) => `${Math.round(p.x * 100)},${Math.round(p.y * 100)}`)).size === 4 && pts.every(mid)) return 'decision'
  if (s.outline.some((r) => /ellipse|arc/i.test(r.t))) return 'terminator'
  return 'task'
}

const LETTER_LABELS: [RegExp, Letter][] = [
  [/^(responsible|owner|process owner|resources?|assigned to|assignee|performer|actor|role)$/i, 'R'],
  [/^(accountable|approver|approved by)$/i, 'A'],
  [/^consulted$/i, 'C'],
  [/^informed$/i, 'I'],
]
const FIELD_LABELS: [RegExp, 'description' | 'notes' | 'sla' | 'id'][] = [
  [/^(description|details?|summary)$/i, 'description'],
  [/^(notes?|comments?|remarks?)$/i, 'notes'],
  [/^(time limit|sla|duration|cycle time|turnaround|time)$/i, 'sla'],
  [/^step id$/i, 'id'],
]

/** Who may change a document, and who may only read it */
const ACCESS_LABELS: [RegExp, keyof Access][] = [
  [/^(can edit|editors?)$/i, 'editors'],
  [/^(can read|readers?|read[- ]only)$/i, 'readers'],
]
/** Rows this app writes for a reader of the drawing; they say nothing that the shape does not already say, so they are not read back */
const DERIVED_LABELS = /^(kept in|hands off to|change notes)$/i

// ---- lines ----

/** The points a connector runs through, in page inches. Its geometry is measured from the begin point. */
export function linePath(l: VShape): [number, number][] {
  const bx = num(l.cells.BeginX, NaN)
  const by = num(l.cells.BeginY, NaN)
  const ex = num(l.cells.EndX, NaN)
  const ey = num(l.cells.EndY, NaN)
  if (![bx, by, ex, ey].every(Number.isFinite)) return []
  const mid = l.outline.slice(1, -1).filter((r) => Number.isFinite(r.x) && Number.isFinite(r.y)).map((r) => [bx + r.x, by + r.y] as [number, number])
  return [[bx, by], ...mid, [ex, ey]].map((p) => [Math.round(p[0]! * 1000) / 1000, Math.round(p[1]! * 1000) / 1000] as [number, number])
}

const near = (p: [number, number], s: VShape) => Math.hypot(Math.max(s.x - p[0], 0, p[0] - s.x - s.w), Math.max(s.y - p[1], 0, p[1] - s.y - s.h))
/** How far a point is from a polyline, and the nearest spot on it. */
function onPath(p: [number, number], path: [number, number][]): number {
  let best = Infinity
  for (let i = 1; i < path.length; i++) {
    const [ax, ay] = path[i - 1]!
    const [bx, by] = path[i]!
    const len = (bx - ax) ** 2 + (by - ay) ** 2
    const t = len ? Math.max(0, Math.min(1, ((p[0] - ax) * (bx - ax) + (p[1] - ay) * (by - ay)) / len)) : 0
    best = Math.min(best, Math.hypot(p[0] - ax - t * (bx - ax), p[1] - ay - t * (by - ay)))
  }
  return best
}

interface Joined { source: string; target: string; line: VShape; label: string; path: [number, number][]; mended: boolean }

/**
 * Every link the drawing shows. A connector glued at both ends is one link. An end that is not glued is taken to reach
 * the step it touches, or else to run on into another line it touches (a line drawn in two pieces, or one joining the
 * side of another), following that line to where it goes.
 */
function joinLoose(lines: VShape[], paths: Map<VShape, [number, number][]>, steps: VShape[], gluedTo: (l: VShape, end: 'begin' | 'end') => string | undefined, idOf: (s: VShape) => string | undefined): { links: Joined[]; loose: VShape[] } {
  const TOUCH = 0.3
  const MEET = 0.12
  type End = 'begin' | 'end'
  const point = (l: VShape, end: End) => (end === 'begin' ? paths.get(l)![0] : paths.get(l)![paths.get(l)!.length - 1])
  const direct = (l: VShape, end: End): string | undefined => {
    const g = gluedTo(l, end)
    if (g) return g
    const p = point(l, end)
    if (!p) return undefined
    const hit = steps.map((s) => ({ s, d: near(p, s) })).filter((x) => x.d <= TOUCH).sort((a, b) => a.d - b.d)[0]
    return hit ? idOf(hit.s) : undefined
  }
  interface Reach { id: string; path: [number, number][]; label: string }
  // where an unattached end leads: along the lines it touches, forwards from a loose head, backwards from a loose tail
  const follow = (from: VShape, end: End, seen: Set<VShape>): Reach[] => {
    const p = point(from, end)
    if (!p) return []
    const out: Reach[] = []
    for (const l of lines) {
      if (seen.has(l) || !paths.get(l)!.length || onPath(p, paths.get(l)!) > MEET) continue
      seen.add(l)
      const id = direct(l, end)
      const path = paths.get(l)!
      if (id) out.push({ id, path, label: l.text })
      else out.push(...follow(l, end, seen).map((r) => ({ ...r, label: r.label || l.text })))
    }
    return out
  }
  const links: Joined[] = []
  const loose: VShape[] = []
  const used = new Set<VShape>()
  for (const line of lines) {
    const a = direct(line, 'begin')
    const b = direct(line, 'end')
    const path = paths.get(line)!
    const glued = !!gluedTo(line, 'begin') && !!gluedTo(line, 'end')
    if (a && b) {
      if (a !== b) links.push({ source: a, target: b, line, label: line.text, path, mended: !glued })
      else loose.push(line)
      continue
    }
    const found: Joined[] = []
    if (a && !b) for (const r of follow(line, 'end', new Set([line]))) if (r.id !== a) found.push({ source: a, target: r.id, line, label: line.text || r.label, path: [...path, ...r.path.slice(-1)], mended: true })
    if (b && !a) for (const r of follow(line, 'begin', new Set([line]))) if (r.id !== b) found.push({ source: r.id, target: b, line, label: line.text || r.label, path: [...r.path.slice(0, 1), ...path], mended: true })
    if (found.length) {
      links.push(...found)
      used.add(line)
    } else loose.push(line)
  }
  return { links, loose }
}

// ---- the title and the key ----

const colourOf = (s: VShape) => {
  const c = (s.cells.FillForegnd ?? '').toLowerCase()
  return /^#[0-9a-f]{6}$/.test(c) && c !== '#ffffff' && c !== '#000000' ? c : undefined
}
const shapeOfName = (name: string): ShapeKind =>
  /subprocess/i.test(name) ? 'subprocess' : /decision|gateway/i.test(name) ? 'decision' : /database|data store/i.test(name) ? 'database' : /document/i.test(name) ? 'document' : /start|end|terminator/i.test(name) ? 'terminator' : 'task'
/** What a key entry stands for: its words first (keys are often drawn with whatever shape was handy), then its shape. */
const legendShape = (text: string, name: string): ShapeKind =>
  /database|data store/i.test(text) ? 'database' : /^documents?$/i.test(text) ? 'document' : /gateway|decision/i.test(text) ? 'decision' : /^group$/i.test(text) ? 'group' : /^notes?$/i.test(text) ? 'note' : /input|output|start|end/i.test(text) ? 'terminator' : /sub-?process|external process|core process|same process/i.test(text) ? 'subprocess' : shapeOfName(name)

export interface DrawingParts { title?: VShape; legend: LegendItem[]; legendShapes: VShape[] }

/** The heading of a page and its key, whether this app drew them or a person did. */
export function drawingParts(shapes: VShape[], connects: VConnect[], height: number): DrawingParts {
  const glued = new Set(connects.map((c) => c.to))
  const free = shapes.filter((s) => !glued.has(s.id) && classify(s) !== 'line')
  const heading =
    free.find((s) => /^title(\.\d+)?$/i.test(s.name)) ??
    free
      .filter((s) => !s.parent && s.text && /^(sheet|shape)?[\s.\d]*$/i.test(s.name) && !/:/.test(s.text) && s.text.length < 90 && s.y > height * 0.85)
      .sort((a, b) => b.y - a.y || a.x - b.x)[0]
  const marker = shapes.find((s) => /^(legend|key)$/i.test(s.text))
  const mine = shapes.filter((s) => /^legend item/i.test(s.name))
  // a drawn key is a group holding the word "Legend" and one shape for each entry
  const entries = mine.length ? mine : marker?.parent ? shapes.filter((s) => s.parent === marker.parent && s !== marker && s.text && s.text !== '+') : []
  if (marker?.parent && !mine.length) {
    const row = marker.y + marker.h / 2
    entries.push(...free.filter((s) => s.parent !== marker.parent && /^(group|notes?|database|documents?|gateway|sub-?process|core process|input ?\/ ?output)$/i.test(s.text) && s.x > marker.x && Math.abs(s.y + s.h / 2 - row) < 1))
  }
  entries.sort((a, b) => a.x - b.x || b.y - a.y)
  const legend = entries.map((s) => {
    const color = colourOf(s)
    const shape = (s.data.Symbol as ShapeKind | undefined) ?? legendShape(s.text, s.name)
    return { label: s.text, shape, ...(color && color !== '#e2e8f0' ? { color } : {}) }
  })
  const group = marker?.parent
  const legendShapes = entries.length ? shapes.filter((s) => (group && !mine.length && s.parent === group) || entries.includes(s) || s === marker || /^legend/i.test(s.name)) : []
  return { ...(heading ? { title: heading } : {}), legend, legendShapes }
}

function build(shapes: VShape[], connects: VConnect[], title: string, height = 0): ImportResult & { shapeOf: Record<string, string> } {
  const warnings: string[] = []
  const byId = new Map(shapes.map((s) => [s.id, s]))
  const kind = new Map(shapes.map((s) => [s, classify(s)]))
  const glued = new Set(connects.map((c) => c.to))
  const underLane = (s: VShape) => {
    for (let p = s.parent; p; p = p.parent) if (kind.get(p) === 'lane') return true
    return false
  }
  const centre = (s: VShape): Point => ({ x: s.x + s.w / 2, y: s.y + s.h / 2 })

  const own = (s: VShape): string => {
    if (s.text) return s.text
    for (const t of shapes) if (t.text && t.parent === s) return t.text
    return ''
  }
  // lanes: in reading order, whichever way they run on the page (this app's own band for steps with no lane is not one)
  const parts = drawingParts(shapes, connects, height)
  const furniture = new Set([...parts.legendShapes, ...(parts.title ? [parts.title] : [])])
  const laneShapes = shapes.filter((s) => kind.get(s) === 'lane' && !/^no lane$/i.test(own(s)))
  const spread = (xs: number[]) => (xs.length ? Math.max(...xs) - Math.min(...xs) : 0)
  const stacked = spread(laneShapes.map((s) => centre(s).y)) >= spread(laneShapes.map((s) => centre(s).x))
  laneShapes.sort(stacked ? (a, b) => centre(b).y - centre(a).y : (a, b) => centre(a).x - centre(b).x)
  if (!stacked && laneShapes.length > 1) warnings.push('The lanes ran left to right in Visio. Here they run top to bottom.')
  const lanes: Lane[] = []
  const laneOf = new Map<VShape, string>()
  for (const s of laneShapes) {
    const name = own(s) || `Lane ${lanes.length + 1}`
    const id = uniqueId(lanes.map((l) => l.id), slug(name, 'lane'))
    lanes.push({ id, name })
    laneOf.set(s, id)
  }
  const laneFor = (s: VShape): string | undefined => {
    const c = centre(s)
    const inside = laneShapes.filter((l) => l.w > 0 && l.h > 0 && c.x >= l.x && c.x <= l.x + l.w && c.y >= l.y && c.y <= l.y + l.h)
    inside.sort((a, b) => a.w * a.h - b.w * b.h)
    return inside.length ? laneOf.get(inside[0]) : undefined
  }

  // steps
  const isStep = (s: VShape) => {
    const k = kind.get(s)
    if (!k || k === 'lane' || k === 'line' || k === 'skip' || furniture.has(s)) return false
    if (underLane(s) && !glued.has(s.id)) return false
    return !!s.text || glued.has(s.id)
  }
  const marks = new Map<VShape, VShape>()
  const candidates = shapes.filter(isStep)
  for (const s of candidates) {
    if (own(s).trim() !== '+') continue
    const c = centre(s)
    const host = candidates
      .filter((t) => t !== s && own(t).trim() !== '+' && c.x >= t.x && c.x <= t.x + t.w && c.y >= t.y && c.y <= t.y + t.h)
      .sort((a, b) => a.w * a.h - b.w * b.h)[0]
    if (host) marks.set(s, host)
  }
  const found = candidates.filter((s) => !marks.has(s)).map((s) => ({ s, lane: laneFor(s) }))
  if (!found.length) throw new Error('No steps were found in this drawing. A flowchart with shapes that have text in them can be read.')
  const laneIndex = (id?: string) => (id === undefined ? lanes.length : lanes.findIndex((l) => l.id === id))
  found.sort((a, b) => laneIndex(a.lane) - laneIndex(b.lane) || (stacked ? centre(a.s).x - centre(b.s).x : centre(b.s).y - centre(a.s).y))

  const roles: Role[] = []
  const roleId = (name: string) => {
    const have = roles.find((r) => r.name.toLowerCase() === name.toLowerCase())
    if (have) return have.id
    const id = uniqueId(roles.map((r) => r.id), slug(name, 'role'))
    roles.push({ id, name })
    return id
  }
  const nodes: Step[] = []
  const nodeOf = new Map<VShape, string>()
  for (const { s, lane } of found) {
    const raci: Raci = {}
    const meta: Record<string, unknown> = {}
    let description: string | undefined
    let notes: string | undefined
    let sla: string | undefined
    let wanted: string | undefined
    const access: Access = {}
    const sub: Partial<Record<'process' | 'step' | 'path', string>> = {}
    const k = kind.get(s)!
    for (const [label, value] of Object.entries(s.data)) {
      const letter = LETTER_LABELS.find(([re]) => re.test(label))?.[1]
      const field = FIELD_LABELS.find(([re]) => re.test(label))?.[1]
      const who = ACCESS_LABELS.find(([re]) => re.test(label))?.[1]
      const ref = k === 'process' ? ({ process: 'process', 'process step': 'step', 'process file': 'path' } as const)[label.toLowerCase()] : undefined
      if (DERIVED_LABELS.test(label)) continue
      if (who) {
        for (const name of value.split(/\s*[,;]\s*/).filter(Boolean)) {
          const id = roleId(name)
          const have = access[who] ?? (access[who] = [])
          if (!have.includes(id)) have.push(id)
        }
      } else if (ref && (ref === 'path' || ID_PATTERN.test(value))) sub[ref] = value
      else if (letter) {
        for (const name of value.split(/\s*[,;]\s*/).filter(Boolean)) {
          const id = roleId(name)
          const have = raci[letter] ?? (raci[letter] = [])
          if (!have.includes(id)) have.push(id)
        }
      } else if (field === 'description') description = value
      else if (field === 'notes') notes = value
      else if (field === 'sla') sla = value
      else if (field === 'id') wanted = value
      else if (label !== 'Symbol') meta[label] = value
    }
    const label = s.text || `Step ${s.id}`
    const taken = nodes.map((n) => n.id)
    const id = wanted && ID_PATTERN.test(wanted) && !taken.includes(wanted) ? wanted : uniqueId(taken, slug(label, 'step'))
    const attachments: Attachment[] = s.links.map((l, i) => ({ id: `a${i + 1}`, title: l.title || titleFromAddress(l.url), url: l.url }))
    const subprocess: ProcessRef | undefined = sub.process ? { process: sub.process, ...(sub.step && ID_PATTERN.test(sub.step) ? { step: sub.step } : {}), ...(sub.path ? { path: sub.path } : {}) } : undefined
    // a shape drawn as one of the key's kinds, or in a colour, keeps that look (a document or sub-process step already has its shape)
    const drawn = shapeOfName(s.name)
    const color = colourOf(s)
    const implied = k === 'document' || k === 'process'
    const look = { ...(!implied && (drawn === 'subprocess' || drawn === 'database' || drawn === 'document') ? { shape: drawn } : {}), ...(color ? { color } : {}) }
    if (Object.keys(look).length) meta.look = look
    nodes.push({
      id,
      type: k,
      label,
      ...(lane ? { lane } : {}),
      ...(description ? { description } : {}),
      ...(sla ? { sla } : {}),
      ...(notes ? { notes } : {}),
      ...(Object.keys(raci).length ? { raci } : {}),
      ...(attachments.length ? { attachments } : {}),
      ...(access.editors || access.readers ? { access } : {}),
      ...(subprocess ? { subprocess } : {}),
      ...(Object.keys(meta).length ? { metadata: meta } : {}),
    })
    nodeOf.set(s, id)
  }

  for (const [mark, host] of marks) if (nodeOf.has(host)) nodeOf.set(mark, nodeOf.get(host)!)

  // links: a connector is glued to a shape at each end (a point on a shape inside a group counts for the shape that holds it)
  const stepOf = (sheet: string | undefined) => {
    for (let s = sheet === undefined ? undefined : byId.get(sheet); s; s = s.parent) {
      const n = nodeOf.get(s)
      if (n) return n
    }
    return undefined
  }
  const ends = new Map<string, { begin?: string; end?: string }>()
  for (const c of connects) {
    const e = ends.get(c.line) ?? {}
    if (/^begin/i.test(c.cell)) e.begin = c.to
    else if (/^end/i.test(c.cell)) e.end = c.to
    ends.set(c.line, e)
  }
  const edges: Link[] = []
  let loose = 0
  let mended = 0
  const lines = shapes.filter((s) => kind.get(s) === 'line')
  const paths = new Map(lines.map((l) => [l, linePath(l)]))
  const joins = joinLoose(lines, paths, found.map((x) => x.s), (l, end) => stepOf(ends.get(l.id)?.[end]), (s) => nodeOf.get(s))
  for (const j of joins.links) {
    let { source: a, target: b } = j
    const line = j.line
    // an arrow head on the first end only means the link runs the other way
    const back = num(line.cells.BeginArrow) > 0 && line.cells.EndArrow !== undefined && num(line.cells.EndArrow) === 0
    if (back) [a, b] = [b, a]
    if (edges.some((x) => x.source === a && x.target === b && (x.label ?? '') === j.label)) continue
    if (j.mended) mended++
    const path = back ? [...j.path].reverse() : j.path
    edges.push({ id: `e${edges.length + 1}`, source: a, target: b, ...(j.label ? { label: j.label } : {}), metadata: { path, line: line.id, ...(j.mended ? { mended: true } : {}) } })
  }
  loose = joins.loose.length
  if (mended) warnings.push(`${mended === 1 ? 'One link was' : `${mended} links were`} not glued to a step at both ends in Visio and ${mended === 1 ? 'was' : 'were'} joined by where the line sits. Check ${mended === 1 ? 'it' : 'them'}.`)
  if (loose) warnings.push(`${loose === 1 ? 'One line is' : `${loose} lines are`} not attached to a step at both ends and ${loose === 1 ? 'was' : 'were'} left out.`)
  if (!edges.length && nodes.length > 1) warnings.push('No connectors were found, so the steps are not linked. Draw the links here.')

  // a start/end shape is a start when nothing leads to it and an end when it leads nowhere
  for (const n of nodes) {
    if (n.type !== 'terminator') continue
    const into = edges.some((e) => e.target === n.id)
    const out = edges.some((e) => e.source === n.id)
    n.type = out && !into ? 'start' : into && !out ? 'end' : 'task'
  }
  const stray = nodes.filter((n) => !edges.some((e) => e.source === n.id || e.target === n.id)).length
  if (stray && edges.length) warnings.push(`${stray === 1 ? 'One shape is' : `${stray} shapes are`} not connected to anything. ${stray === 1 ? 'It was' : 'They were'} imported as steps, and the Problems panel lists ${stray === 1 ? 'it' : 'them'}.`)
  if (shapes.some((s) => kind.get(s) === 'skip' && /phase/i.test(s.name))) warnings.push('Phases were left out.')
  warnings.unshift('Visio’s layout and styling are not copied. The steps were laid out again; Tidy does that any time.')

  const file: ProcessFile = { schemaVersion: 1, id: slug(title, 'process'), name: title, ...(parts.title ? { title: parts.title.text } : {}), ...(parts.legend.length ? { legend: parts.legend } : {}), roles, ...(lanes.length ? { lanes } : {}), nodes, edges }
  return { file: tidy(file), warnings, shapeOf: Object.fromEntries([...nodeOf].filter(([s]) => !marks.has(s)).map(([s, id]) => [id, s.id])) }
}

/** One page of a drawing as it was drawn: every shape where it sits (inches, y upwards) and what is glued to what. */
export interface VsdxPage { name: string; /** the part of the package the page is in */ path: string; width: number; height: number; shapes: VShape[]; connects: VConnect[] }

/** Every page of a .vsdx that is not a background, in order. Throws an Error with a readable message. */
export function vsdxPages(data: Uint8Array): VsdxPage[] {
  let parts: Record<string, Uint8Array>
  let size = 0
  let oversize = false
  try {
    parts = unzipSync(data, {
      filter: (f) => {
        if (!(/^(\[Content_Types\]\.xml|_rels\/|visio\/(_rels|pages|masters)\/)/i.test(f.name) || f.name === 'visio/document.xml')) return false
        // a few megabytes of XML is a big drawing; far more than that is something else
        size += f.originalSize
        if (size > 100_000_000) oversize = true
        return !oversize
      },
    })
  } catch {
    throw new Error('This is not a Visio drawing. Only .vsdx files can be read; open an older .vsd file in Visio and save it as .vsdx first.')
  }
  if (oversize) throw new Error('This drawing is too big to read here.')
  const read = (path: string) => (parts[path] ? strFromU8(parts[path]) : '')
  if (!parts['visio/document.xml']) throw new Error('This file is not a Visio drawing: it has no visio/document.xml inside.')
  const dirOf = (p: string) => p.replace(/[^/]*$/, '')
  const resolve = (dir: string, target: string) => {
    const out: string[] = []
    for (const seg of (target.startsWith('/') ? target.slice(1) : dir + target).split('/')) {
      if (seg === '..') out.pop()
      else if (seg && seg !== '.') out.push(seg)
    }
    return out.join('/')
  }
  const rels = (path: string) => {
    const out: Record<string, { type: string; target: string }> = {}
    for (const r of kids(parseXml(read(path)).children[0], 'Relationship')) out[r.attrs.Id ?? ''] = { type: r.attrs.Type ?? '', target: r.attrs.Target ?? '' }
    return out
  }

  const masters = new Map<string, string>()
  for (const m of kids(parseXml(read('visio/masters/masters.xml')).children[0], 'Master')) masters.set(m.attrs.ID ?? '', m.attrs.NameU || m.attrs.Name || '')

  const pagesRel = Object.values(rels('visio/_rels/document.xml.rels')).find((r) => /\/pages$/.test(r.type))
  const pagesPath = pagesRel ? resolve('visio/', pagesRel.target) : 'visio/pages/pages.xml'
  const pageRels = rels(`${dirOf(pagesPath)}_rels/${pagesPath.replace(/^.*\//, '')}.rels`)
  let pages = kids(parseXml(read(pagesPath)).children[0], 'Page')
    .filter((p) => p.attrs.Background !== '1')
    .map((p) => ({ name: p.attrs.Name || p.attrs.NameU || '', sheet: cellsOf(kid(p, 'PageSheet') ?? p), path: resolve(dirOf(pagesPath), pageRels[kid(p, 'Rel')?.attrs['r:id'] ?? '']?.target ?? '') }))
    .filter((p) => parts[p.path])
  if (!pages.length) {
    pages = Object.keys(parts)
      .filter((k) => /^visio\/pages\/page\d+\.xml$/.test(k))
      .sort((a, b) => a.length - b.length || a.localeCompare(b))
      .map((path) => ({ name: '', path, sheet: {} as Record<string, string> }))
  }
  if (!pages.length) throw new Error('This Visio drawing has no pages.')
  return pages.map((p) => ({ name: p.name, path: p.path, width: num(p.sheet.PageWidth, 11), height: num(p.sheet.PageHeight, 8.5), ...readPage(read(p.path), masters) }))
}

/** Reads a .vsdx drawing: the first page that has shapes. Throws an Error with a readable message. */
export function fromVsdx(data: Uint8Array, title = 'Imported drawing', opts: { page?: number } = {}): ImportResult & { pages: string[]; page: number; shapeOf: Record<string, string> } {
  const pages = vsdxPages(data)
  // a page picked by its place in the drawing (0 is the first page that is not a background)
  const page = opts.page !== undefined ? pages[opts.page] : (pages.find((p) => p.shapes.length) ?? pages[0]!)
  if (!page) throw new Error(`This drawing has no page ${opts.page}.`)
  const result = build(page.shapes, page.connects, title, page.height)
  if (pages.length > 1 && opts.page === undefined) result.warnings.push(`The drawing has ${pages.length} pages. Only ${page.name ? `“${page.name}”` : 'the first one with shapes'} was imported.`)
  return { ...result, pages: pages.map((p) => p.name), page: pages.indexOf(page) }
}

// ---- writing ----

const NS = 'xmlns="http://schemas.microsoft.com/office/visio/2012/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xml:space="preserve"'
const PROLOG = '<?xml version="1.0" encoding="utf-8" ?>\n'
const REL = 'http://schemas.microsoft.com/visio/2010/relationships'
const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships'

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)
// characters XML 1.0 cannot hold at all
const clean = (s: string) => s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
const f = (n: number) => String(Math.round(n * 1e5) / 1e5)
const hex = (c: string) => (/^#[0-9a-f]{6}$/i.test(c) ? c : /^#[0-9a-f]{3}$/i.test(c) ? `#${c[1]}${c[1]}${c[2]}${c[2]}${c[3]}${c[3]}` : undefined)
const mix = (a: string, b: string, t: number) => {
  const p = (h: string, i: number) => parseInt(h.slice(1 + i * 2, 3 + i * 2), 16)
  return `#${[0, 1, 2].map((i) => Math.round(p(a, i) * t + p(b, i) * (1 - t)).toString(16).padStart(2, '0')).join('')}`
}

interface Draw {
  name: string
  /** the box on the page in inches: lower left corner, y upwards */
  x: number
  y: number
  w: number
  h: number
  /** the outline in the shape's own inches, y upwards; closed when it ends where it began */
  outline: [number, number][]
  fill?: string
  line?: string
  weight?: number
  round?: number
  text?: string
  size?: number
  bold?: boolean
  /** further open lines drawn inside the shape */
  extra?: [number, number][][]
  /** the text runs up the shape, inside a strip this wide */
  strip?: number
  data?: [string, string][]
  /** hyperlinks and storage paths: one row each in the shape's Hyperlink section */
  links?: { title: string; url: string }[]
}

/** A connector from one step to another: points on the page in inches (y upwards), the step names it is glued to, and where its label hangs. */
interface Wire {
  from: string
  to: string
  pts: [number, number][]
  mid: [number, number]
  text?: string
}

const cell = (n: string, v: string | number, formula?: string) => `<Cell N="${n}" V="${typeof v === 'number' ? f(v) : esc(v)}"${formula ? ` F="${esc(formula)}"` : ''}/>`
const charSection = (pt: number, bold?: boolean) => `<Section N="Character"><Row IX="0">${cell('Size', pt / 72)}${cell('Color', '#17212b')}${bold ? cell('Style', 1) : ''}</Row></Section>`
const paraSection = '<Section N="Paragraph"><Row IX="0"><Cell N="HorzAlign" V="1"/></Row></Section>'
const LAYER = '<Section N="Layer"><Row IX="0"><Cell N="Name" V="Connector"/><Cell N="Color" V="255"/><Cell N="Status" V="0"/><Cell N="Visible" V="1"/><Cell N="Print" V="1"/><Cell N="Active" V="0"/><Cell N="Lock" V="0"/><Cell N="Snap" V="1"/><Cell N="Glue" V="1"/><Cell N="NameUniv" V="Connector"/><Cell N="ColorTrans" V="0"/></Row></Section>'
const GLUE_BEGIN = '_WALKGLUE(BegTrigger,EndTrigger,WalkPreference)'
const GLUE_END = '_WALKGLUE(EndTrigger,BegTrigger,WalkPreference)'
const LINE_COLOR = '#475569'

/** Visio's own "Dynamic connector": a line that follows the shapes it is glued to and finds its own way between them. */
const CONNECTOR_MASTER = `<Shape ID="1" OriginalID="0" Type="Shape" LineStyle="0" FillStyle="0" TextStyle="0">${[
  cell('PinX', 1.77165, 'GUARD((BeginX+EndX)/2)'),
  cell('PinY', 1.77165, 'GUARD((BeginY+EndY)/2)'),
  cell('Width', 1.1811, 'GUARD(EndX-BeginX)'),
  cell('Height', -1.1811, 'GUARD(EndY-BeginY)'),
  cell('LocPinX', 0.59055, 'GUARD(Width*0.5)'),
  cell('LocPinY', -0.59055, 'GUARD(Height*0.5)'),
  cell('Angle', 0, 'GUARD(0DA)'),
  cell('FlipX', 0, 'GUARD(FALSE)'),
  cell('FlipY', 0, 'GUARD(FALSE)'),
  cell('ResizeMode', 0),
  cell('BeginX', 1.1811),
  cell('BeginY', 2.3622),
  cell('EndX', 2.3622),
  cell('EndY', 1.1811),
  cell('LineColor', LINE_COLOR),
  cell('LineWeight', 0.0156),
  cell('LinePattern', 1),
  cell('EndArrow', 13),
  cell('EndArrowSize', 2),
  cell('TxtPinX', 0, 'SETATREF(Controls.TextPosition)'),
  cell('TxtPinY', -1.1811, 'SETATREF(Controls.TextPosition.Y)'),
  cell('TxtWidth', 0.55556, 'MAX(TEXTWIDTH(TheText),5*Char.Size)'),
  cell('TxtHeight', 0.24444, 'TEXTHEIGHT(TheText,TxtWidth)'),
  cell('TxtLocPinX', 0.27778, 'TxtWidth*0.5'),
  cell('TxtLocPinY', 0.12222, 'TxtHeight*0.5'),
  cell('TxtAngle', 0),
  cell('LockHeight', 1),
  cell('LockCalcWH', 1),
  cell('NoAlignBox', 1),
  cell('DynFeedback', 2),
  cell('GlueType', 2),
  cell('ObjType', 2),
  cell('NoLiveDynamics', 1),
  cell('ShapeSplittable', 1),
  cell('LayerMember', 0),
].join('')}${charSection(8)}<Section N="Control"><Row N="TextPosition">${cell('X', 0)}${cell('Y', -1.1811)}${cell('XDyn', 0, 'Controls.TextPosition')}${cell('YDyn', -1.1811, 'Controls.TextPosition.Y')}${cell('XCon', 5, 'IF(OR(STRSAME(SHAPETEXT(TheText),""),HideText),5,0)')}${cell('YCon', 0)}${cell('CanGlue', 0)}${cell('Prompt', 'Reposition Text')}</Row></Section><Section N="Geometry" IX="0">${cell('NoFill', 1)}${cell('NoLine', 0)}${cell('NoShow', 0)}${cell('NoSnap', 0)}${cell('NoQuickDrag', 0)}<Row T="MoveTo" IX="1">${cell('X', 0)}${cell('Y', 0)}</Row><Row T="LineTo" IX="2">${cell('X', 0)}${cell('Y', -1.1811)}</Row><Row T="LineTo" IX="3">${cell('X', 1.1811)}${cell('Y', -1.1811)}</Row></Section></Shape>`

/** A document: a box with a wavy bottom edge, drawn as a polyline in the shape's own inches */
const documentOutline = (w: number, h: number): [number, number][] => {
  const base = h * 0.14
  const wave = h * 0.1
  const steps = 16
  const bottom: [number, number][] = []
  for (let i = steps; i >= 0; i--) bottom.push([(w * i) / steps, base + wave * Math.sin((2 * Math.PI * i) / steps)])
  return [[0, h], [w, h], ...bottom, [0, h]]
}

/** The drawing's comment author: the notes come from the change log, so no person is named as having written them */
const COMMENT_AUTHOR = { name: 'Change log', initials: 'CL' }
/** Visio writes dates in comments as local time with no zone; these are UTC read the same way, to the second */
const stamp = (iso: string | undefined, fallback: string) => {
  const d = new Date(iso ?? fallback)
  return Number.isNaN(d.getTime()) ? '2000-01-01T00:00:00' : d.toISOString().slice(0, 19)
}

export interface VsdxOptions {
  /** Notes from the change log. Each becomes a comment on the shape it is about, or on the page. */
  notes?: ExportNote[]
  /** The date given to a note that has none (work in progress). Without it, the newest date among the notes is used. */
  now?: string
}

/** The process as a drawing Visio can open: lanes as bands, steps as flowchart shapes, links as connectors glued to them. */
export function toVsdx(file: ProcessFile, opts: VsdxOptions = {}): { bytes: Uint8Array; warnings: string[] } {
  return toVsdxSet([file], opts)
}

/** Several processes as one drawing, a page each, in the order given. The change-log notes in the options are the first process's. */
export function toVsdxSet(files: ProcessFile[], opts: VsdxOptions = {}): { bytes: Uint8Array; warnings: string[] } {
  if (!files.length) throw new Error('There is nothing to draw.')
  const taken: string[] = []
  const pages = files.map((file, i) => {
    const base = clean(drawingOf(file)?.page ?? file.name ?? 'Process').slice(0, 31) || 'Process'
    let name = base
    for (let k = 2; taken.includes(name.toLowerCase()); k++) name = `${base.slice(0, 27)} (${k})`
    taken.push(name.toLowerCase())
    return { name, ...drawPage(file, i === 0 ? opts : {}) }
  })
  // the notes as the comments Visio shows under Review, each on its page
  let count = 0
  const comments = pages.flatMap((pg, i) => pg.comments.map((c) => `<CommentEntry AuthorID="1" PageID="${i}"${c.shape === undefined ? '' : ` ShapeID="${c.shape}"`} Date="${c.date}" EditDate="${c.date}" Done="0" CommentID="${++count}">${esc(clean(c.text))}</CommentEntry>`))
  const warnings = ['Not yet tried in Visio itself. If a file does not open, tell me what Visio says.']
  if (comments.length) warnings.push(`${comments.length === 1 ? 'One change-log note is' : `${comments.length} change-log notes are`} in the drawing as comments (in Visio: Review, then Show Comments). Each says which version it is from.`)
  return { bytes: packDrawing(pages, comments), warnings }
}

interface Box { x: number; y: number; w: number; h: number }
/** Where things sat in the drawing a process came from (inches, y upwards), so it can be drawn the same way again. */
export interface DrawingMeta {
  page?: string
  titleBox?: Box
  legendBox?: Box
  notes?: (Box & { text: string; color?: string; links?: { step: string; toNote: boolean; path?: [number, number][] }[] })[]
  /** where the key's heading and each of its entries sat, by their words */
  keys?: (Box & { label: string })[]
  /** the colour behind the word at the head of the key */
  legendColor?: string
  /** boxes of plain text in the page header, such as the document number */
  stamps?: (Box & { text: string })[]
}
const drawingOf = (file: ProcessFile) => file.metadata?.drawing as DrawingMeta | undefined
const boxOf = (s: Step) => s.metadata?.box as Box | undefined
const SYMBOL_FILL = '#e2e8f0'

/** The outline of a shape in its own inches, how rounded its corners are, and any lines inside it. */
function outlineOf(shape: ShapeKind, w: number, h: number): { outline: [number, number][]; round: number; extra?: [number, number][][] } {
  const box: [number, number][] = [[0, 0], [w, 0], [w, h], [0, h], [0, 0]]
  if (shape === 'decision') return { outline: [[w / 2, 0], [w, h / 2], [w / 2, h], [0, h / 2], [w / 2, 0]], round: 0 }
  if (shape === 'terminator') return { outline: box, round: h / 2 }
  if (shape === 'subprocess') {
    const e = Math.min(w * 0.1, 0.15)
    return { outline: box, round: 0, extra: [[[e, 0], [e, h]], [[w - e, 0], [w - e, h]]] }
  }
  if (shape === 'document') return { outline: documentOutline(w, h), round: 0 }
  if (shape === 'database') {
    const e = Math.min(h * 0.14, 0.18)
    return { outline: [[0, e], [w * 0.2, 0], [w * 0.8, 0], [w, e], [w, h - e], [w * 0.8, h], [w * 0.2, h], [0, h - e], [0, e]], round: 0, extra: [[[0, h - e], [w * 0.2, h - 2 * e], [w * 0.8, h - 2 * e], [w, h - e]]] }
  }
  if (shape === 'note') return { outline: [[0, 0], [w, 0], [w, h * 0.75], [w * 0.85, h], [0, h], [0, 0]], round: 0 }
  return { outline: box, round: 0.05 }
}
const SHAPE_NAME: Record<ShapeKind, string> = { task: 'Process', subprocess: 'Subprocess', decision: 'Decision', terminator: 'Start/End', document: 'Document', database: 'Database', note: 'Note', group: 'Group' }

/** What the change log says about a shape or the page, to become a comment: the shape it is on (if any), when, and the words */
interface PageNote { shape?: number; date: string; text: string }

/** The shapes and connections of one page, and the change-log notes that belong on it. */
function drawPage(file: ProcessFile, opts: VsdxOptions): { xml: string; width: number; height: number; comments: PageNote[] } {
  const L = layout(file)
  const IN = 1 / 96 // inches per pixel
  const M = 0.6 // margin
  const drawing = drawingOf(file)
  // drawn as it was when the steps remember where they sat; otherwise laid out from the lanes
  const boxed = file.nodes.some(boxOf)
  const X = (x: number) => M + x * IN
  const Y = (y: number) => M + (L.height - y) * IN
  const HEAD = 28 * IN
  let next = 0

  /** A two-dimensional shape. Its outline is written as fractions of its box, so it stays right when resized in Visio. */
  const draw = (o: Draw): { id: number; name: string; xml: string } => {
    const id = ++next
    const name = `${o.name}.${id}`
    const cells: string[] = [
      cell('PinX', o.x + o.w / 2),
      cell('PinY', o.y + o.h / 2),
      cell('Width', o.w),
      cell('Height', o.h),
      cell('LocPinX', o.w / 2),
      cell('LocPinY', o.h / 2),
      cell('Angle', 0),
      cell('FlipX', 0),
      cell('FlipY', 0),
      cell('ResizeMode', 0),
      cell('ObjType', 1),
      cell('LineColor', o.line ?? LINE_COLOR),
      cell('LineWeight', o.weight ?? 0.0156),
      cell('LinePattern', o.line === 'none' ? 0 : 1),
    ]
    if (o.round) cells.push(cell('Rounding', o.round))
    if (o.fill) cells.push(cell('FillForegnd', o.fill), cell('FillPattern', 1))
    else cells.push(cell('FillPattern', 0))
    cells.push(cell('VerticalAlign', 1))
    if (o.strip !== undefined) {
      // the text block is a strip down the left side, read from the bottom up
      cells.push(cell('TxtPinX', o.strip / 2), cell('TxtPinY', o.h / 2), cell('TxtLocPinX', o.h / 2), cell('TxtLocPinY', o.strip / 2), cell('TxtWidth', o.h), cell('TxtHeight', o.strip), cell('TxtAngle', Math.PI / 2))
    }
    const rows = (o.data ?? []).filter(([, v]) => v)
    const prop = rows.length
      ? `<Section N="Property">${rows.map(([label, value], i) => `<Row N="${esc(label.replace(/[^A-Za-z0-9]/g, '') || `P${i}`)}"><Cell N="Value" V="${esc(clean(value))}" U="STR"/><Cell N="Label" V="${esc(label)}"/><Cell N="Type" V="0"/><Cell N="Invisible" V="0"/></Row>`).join('')}</Section>`
      : ''
    // Visio's own rows are named Row_1, Row_2 ... ; none is the default, so a double click keeps editing the text
    const hyperlinks = (o.links ?? []).filter((l) => l.url.trim())
    const linkRows = hyperlinks.length
      ? `<Section N="Hyperlink">${hyperlinks.map((l, i) => `<Row N="Row_${i + 1}">${cell('Description', clean(l.title))}${cell('Address', clean(l.url.trim()))}${cell('SubAddress', '')}${cell('ExtraInfo', '')}${cell('Frame', '')}${cell('SortKey', i + 1)}${cell('NewWindow', 0)}${cell('Default', 0)}${cell('Invisible', 0)}</Row>`).join('')}</Section>`
      : ''
    const frac = (v: number, d: number) => f(d ? v / d : 0)
    const extra = (o.extra ?? []).map((path, k) => `<Section N="Geometry" IX="${k + 1}">${cell('NoFill', 1)}${path.map(([x, y], i) => `<Row T="${i ? 'RelLineTo' : 'RelMoveTo'}" IX="${i + 1}"><Cell N="X" V="${frac(x, o.w)}"/><Cell N="Y" V="${frac(y, o.h)}"/></Row>`).join('')}</Section>`).join('')
    const geom = `<Section N="Geometry" IX="0">${cell('NoFill', o.fill ? 0 : 1)}${cell('NoLine', 0)}${cell('NoShow', 0)}${cell('NoSnap', 0)}${cell('NoQuickDrag', 0)}${o.outline.map(([x, y], i) => `<Row T="${i ? 'RelLineTo' : 'RelMoveTo'}" IX="${i + 1}"><Cell N="X" V="${frac(x, o.w)}"/><Cell N="Y" V="${frac(y, o.h)}"/></Row>`).join('')}</Section>`
    const text = o.text ? `<Text>${esc(clean(o.text))}</Text>` : ''
    return { id, name, xml: `<Shape ID="${id}" Type="Shape" Name="${esc(name)}" NameU="${esc(name)}">${cells.join('')}${charSection(o.size ?? 8, o.bold)}${paraSection}${prop}${linkRows}${geom}${extra}${text}</Shape>` }
  }

  /** A connector, written the way Visio writes its own: begin point at the origin, so it re-routes when a step it is glued to moves. */
  const wire = (w: Wire): { id: number; xml: string } => {
    const id = ++next
    const name = `Dynamic connector.${id}`
    const [bx, by] = w.pts[0]
    const [ex, ey] = w.pts[w.pts.length - 1]
    const dx = ex - bx
    const dy = ey - by
    const cells = [
      cell('PinX', (bx + ex) / 2, 'Inh'),
      cell('PinY', (by + ey) / 2, 'Inh'),
      cell('Width', dx, 'GUARD(EndX-BeginX)'),
      cell('Height', dy, 'GUARD(EndY-BeginY)'),
      cell('LocPinX', dx / 2, 'Inh'),
      cell('LocPinY', dy / 2, 'Inh'),
      cell('BeginX', bx, GLUE_BEGIN),
      cell('BeginY', by, GLUE_BEGIN),
      cell('EndX', ex, GLUE_END),
      cell('EndY', ey, GLUE_END),
      cell('LayerMember', 0),
      cell('BegTrigger', 2, `_XFTRIGGER(${w.from}!EventXFMod)`),
      cell('EndTrigger', 2, `_XFTRIGGER(${w.to}!EventXFMod)`),
      cell('ShapeRouteStyle', 1),
      cell('ConFixedCode', 6),
      cell('TextBkgnd', '#ffffff'),
    ]
    let control = ''
    if (w.text) {
      const lx = w.mid[0] - bx
      const ly = w.mid[1] - by
      const tw = Math.min(1.7, w.text.length * 0.075 + 0.25)
      cells.push(cell('TxtPinX', lx, 'Inh'), cell('TxtPinY', ly, 'Inh'), cell('TxtWidth', tw, 'Inh'), cell('TxtHeight', 0.24444, 'Inh'), cell('TxtLocPinX', tw / 2, 'Inh'), cell('TxtLocPinY', 0.12222, 'Inh'))
      control = `<Section N="Control"><Row N="TextPosition">${cell('X', lx)}${cell('Y', ly)}${cell('XDyn', lx, 'Inh')}${cell('YDyn', ly, 'Inh')}${cell('XCon', 0, 'Inh')}</Row></Section>`
    }
    // the master draws two bends; this line draws its own points over those, and drops the master's third row when it is straight
    const rows = w.pts.slice(1).map(([x, y], i) => `<Row T="LineTo" IX="${i + 2}">${cell('X', x - bx)}${cell('Y', y - by)}</Row>`)
    if (w.pts.length < 3) rows.push('<Row T="LineTo" IX="3" Del="1"/>')
    const text = w.text ? `<Text>${esc(clean(w.text))}</Text>` : ''
    return { id, xml: `<Shape ID="${id}" Type="Shape" Name="${esc(name)}" NameU="${esc(name)}" Master="2">${cells.join('')}${charSection(8)}${paraSection}${control}<Section N="Geometry" IX="0">${rows.join('')}</Section>${text}</Shape>` }
  }

  // steps next, so the links can name what they are glued to
  const roleName = (id: string) => file.roles.find((r) => r.id === id)?.name ?? id
  // where every step goes, in page inches
  const place = new Map<string, Box>()
  if (boxed) {
    const low = Math.min(...file.nodes.map((n) => boxOf(n)?.y ?? Infinity))
    let spare = 0
    for (const n of file.nodes) place.set(n.id, boxOf(n) ?? { x: M + 2.2 * spare++, y: low - 1.4, w: NODE_W * IN, h: NODE_H * IN })
  } else {
    for (const n of file.nodes) {
      const q = L.at.get(n.id)
      if (q) place.set(n.id, { x: X(q.x), y: Y(q.y + NODE_H), w: NODE_W * IN, h: NODE_H * IN })
    }
  }
  const entries = shownLegend(file)
  const legendCount = entries.length ? entries.length + 1 : 0
  const kept = boxed ? [drawing?.titleBox, legendCount ? drawing?.legendBox : undefined, ...(drawing?.notes ?? []), ...(drawing?.stamps ?? [])].filter((x): x is Box => !!x) : []
  const all = [...place.values(), ...kept]
  // a key with nowhere of its own goes in a strip under everything else
  const home = boxed ? drawing?.legendBox : undefined
  const strip = legendCount && !home ? { x: M, y: Math.min(M, ...all.map((q) => q.y)) - 1.2, w: legendCount * 1.5, h: 0.8 } : undefined
  const legendBox = legendCount ? home ?? strip : undefined
  // entries go back where they were, found by their words (or by their order after one is reworded); a key that has
  // gained or lost entries is drawn as an even row instead
  const isHead = (label: string) => /^(legend|key)$/i.test(label)
  const keys = boxed ? drawing?.keys ?? [] : []
  const head = keys.find((k) => isHead(k.label))
  const spots = keys.filter((k) => !isHead(k.label))
  const free = [...spots]
  const named = entries.map((item) => {
    const i = free.findIndex((k) => k.label === item.label)
    return i < 0 ? undefined : free.splice(i, 1)[0]
  })
  const seats = named.every(Boolean) && !free.length ? named : spots.length === named.length ? spots : undefined
  // everything is moved up if anything would fall off the bottom of the page
  const lift = Math.max(0, M / 2 - Math.min(M, ...all.map((q) => q.y), strip?.y ?? M))

  // lanes first, so everything else is drawn over them (and lifted with everything else: the steps are)
  const rect = (w: number, h: number): [number, number][] => [[0, 0], [w, 0], [w, h], [0, h], [0, 0]]
  const laneXml: string[] = []
  const laneShape = new Map<string, number>()
  ;(boxed ? [] : L.bands).forEach((b, i) => {
    const lane = file.lanes?.find((l) => l.id === b.id)
    const base = i % 2 ? '#e9eef2' : '#f4f6f8'
    const tint = hex(String(lane?.metadata?.color ?? ''))
    const w = L.width * IN
    const h = b.h * IN
    const band = draw({ name: 'Swimlane', x: X(0), y: Y(b.y + b.h) + lift, w, h, outline: rect(w, h), fill: tint ? mix(tint, base, 0.16) : base, line: '#c5cfd8', weight: 0.0104, text: b.name, bold: true, size: 9, strip: HEAD })
    if (b.id) laneShape.set(b.id, band.id)
    laneXml.push(band.xml)
  })
  let right = Math.max(boxed ? M : L.width * IN + M * 2, ...all.map((q) => q.x + q.w + M), legendBox ? legendBox.x + legendBox.w + M : 0)
  let top = Math.max(boxed ? M : L.height * IN + M * 2, ...all.map((q) => q.y + q.h + M / 2))

  const steps = new Map<string, { id: number; name: string }>()
  const stepXml: string[] = []
  // what the change log says about a step, once more as Shape Data, for programs that do not show comments
  const notes = opts.notes ?? []
  const noteLines = new Map<string, string[]>()
  for (const note of notes) {
    if (note.target.kind !== 'step' || !note.target.id) continue
    const list = noteLines.get(note.target.id) ?? []
    list.push(`${note.version}: ${note.text.replace(/\s+/g, ' ')}`)
    noteLines.set(note.target.id, list)
  }
  const rolesOf = (ids: string[] | undefined) => (ids ?? []).map(roleName).join(', ')
  for (const n of file.nodes) {
    const q = place.get(n.id)
    if (!q) continue
    const raci = (l: Letter) => (n.raci?.[l] ?? []).map(roleName).join(', ')
    const keptIn = [...new Set((n.attachments ?? []).map((a) => platformLabel(platformOf(a))))].join(', ')
    const hands = (n.handoffs ?? []).map((x) => `${x.label ? `${x.label}: ` : ''}${x.process}${x.step ? ` / ${x.step}` : ''}`).join('; ')
    const data: [string, string][] = [
      ['Responsible', raci('R')], ['Accountable', raci('A')], ['Consulted', raci('C')], ['Informed', raci('I')],
      ['Description', n.description ?? ''], ['Time limit', n.sla ?? ''], ['Notes', n.notes ?? ''],
      ['Kept in', keptIn], ['Can edit', rolesOf(n.access?.editors)], ['Can read', rolesOf(n.access?.readers)],
      ['Process', n.subprocess?.process ?? ''], ['Process step', n.subprocess?.step ?? ''], ['Process file', n.subprocess?.path ?? ''],
      ['Hands off to', hands],
      ['Change notes', (noteLines.get(n.id) ?? []).join(' | ')],
      ['Step ID', n.id],
    ]
    const look = lookOf(n)
    const shape: ShapeKind = n.type === 'decision' ? 'decision' : look.shape ?? (n.type === 'start' || n.type === 'end' ? 'terminator' : n.type === 'document' ? 'document' : n.type === 'process' ? 'subprocess' : 'task')
    const o = outlineOf(shape, q.w, q.h)
    const s = draw({
      name: n.type === 'start' ? 'Start' : n.type === 'end' ? 'End' : SHAPE_NAME[shape],
      x: q.x,
      y: q.y + lift,
      w: q.w,
      h: q.h,
      outline: o.outline,
      extra: o.extra,
      fill: hex(look.color ?? '') ?? '#ffffff',
      weight: n.type === 'end' ? 0.03 : 0.0156,
      round: o.round,
      text: n.metadata?.kind === 'junction' || n.metadata?.kind === 'group' ? '' : n.label || n.id,
      data,
      links: (n.attachments ?? []).map((a) => ({ title: a.title, url: a.url })),
    })
    steps.set(n.id, s)
    stepXml.push(s.xml)
  }

  // notes go back where they were, as long as their text is still on the file
  const noted = [...file.nodes.map((n) => n.notes ?? ''), ...((file.metadata?.notes as string[] | undefined) ?? [])].join('\n')
  const extras: string[] = []
  const callouts: { from: { id: number; name: string }; to: { id: number; name: string }; a: Box; b: Box; path?: [number, number][] }[] = []
  for (const note of boxed ? drawing?.notes ?? [] : []) {
    if (!noted.includes(note.text.replace(/^(general )?note:?\s*/i, ''))) continue
    const s = draw({ name: 'Note callout', x: note.x, y: note.y + lift, w: note.w, h: note.h, ...outlineOf('note', note.w, note.h), line: '#94a3b8', fill: hex(note.color ?? ''), text: note.text })
    extras.push(s.xml)
    for (const link of note.links ?? []) {
      const other = steps.get(link.step)
      const box = place.get(link.step)
      if (other && box) callouts.push({ from: link.toNote ? other : s, to: link.toNote ? s : other, a: link.toNote ? box : note, b: link.toNote ? note : box, path: link.path })
    }
  }
  if (file.title) {
    const q = (boxed ? drawing?.titleBox : undefined) ?? { x: M, y: top, w: Math.max(4, Math.min(right - M * 2, 12)), h: 0.6 }
    extras.push(draw({ name: 'Title', x: q.x, y: q.y + lift, w: q.w, h: q.h, outline: rect(q.w, q.h), line: 'none', text: file.title, size: 18, bold: true }).xml)
    top = Math.max(top, q.y + q.h + M / 2)
    right = Math.max(right, q.x + q.w + M / 2)
  }
  for (const st of boxed ? drawing?.stamps ?? [] : []) extras.push(draw({ name: 'Title stamp', x: st.x, y: st.y + lift, w: st.w, h: st.h, outline: rect(st.w, st.h), text: st.text }).xml)
  if (legendBox) {
    const unit = legendBox.w / legendCount
    const w = unit * 0.9
    const h = legendBox.h
    const y = legendBox.y + lift
    const top0 = seats && head ? { x: head.x, y: head.y + lift, w: head.w, h: head.h } : { x: legendBox.x, y, w, h }
    extras.push(draw({ name: 'Legend heading', ...top0, outline: rect(top0.w, top0.h), line: 'none', text: 'LEGEND', bold: true, size: 9, fill: boxed ? hex(drawing?.legendColor ?? '') : undefined }).xml)
    entries.forEach((item, i) => {
      const seat = seats?.[i]
      const q = seat ? { x: seat.x, y: seat.y + lift, w: seat.w, h: seat.h } : { x: legendBox.x + unit * (i + 1), y, w, h }
      const o = outlineOf(item.shape, q.w, q.h)
      extras.push(draw({ name: 'Legend item', ...q, outline: o.outline, extra: o.extra, round: o.round, fill: hex(item.color ?? '') ?? SYMBOL_FILL, text: item.label, size: 7, data: [['Symbol', item.shape]] }).xml)
    })
  }

  // links: a polyline from one step to the other, glued to both
  const route = (a: Point, b: Point): { pts: Point[]; mid: Point } => {
    const s = sides(a, b)
    if (s.from === 'r') {
      const sx = a.x + NODE_W, sy = a.y + NODE_H / 2, tx = b.x, ty = b.y + NODE_H / 2
      if (Math.abs(sy - ty) < 1) return { pts: [{ x: sx, y: sy }, { x: tx, y: ty }], mid: { x: (sx + tx) / 2, y: sy } }
      const mx = (sx + tx) / 2
      return { pts: [{ x: sx, y: sy }, { x: mx, y: sy }, { x: mx, y: ty }, { x: tx, y: ty }], mid: { x: mx, y: (sy + ty) / 2 } }
    }
    if (s.from === 't' && s.to === 't') {
      const sx = a.x + NODE_W / 2, sy = a.y, tx = b.x + NODE_W / 2, ty = b.y
      const top = Math.min(sy, ty) - 22
      return { pts: [{ x: sx, y: sy }, { x: sx, y: top }, { x: tx, y: top }, { x: tx, y: ty }], mid: { x: (sx + tx) / 2, y: top } }
    }
    const down = s.from === 'b'
    const sx = a.x + NODE_W / 2, sy = down ? a.y + NODE_H : a.y, tx = b.x + NODE_W / 2, ty = down ? b.y : b.y + NODE_H
    if (Math.abs(sx - tx) < 1) return { pts: [{ x: sx, y: sy }, { x: tx, y: ty }], mid: { x: sx, y: (sy + ty) / 2 } }
    const my = (sy + ty) / 2
    return { pts: [{ x: sx, y: sy }, { x: sx, y: my }, { x: tx, y: my }, { x: tx, y: ty }], mid: { x: (sx + tx) / 2, y: my } }
  }
  const wireXml: string[] = []
  const wireShape = new Map<string, number>()
  const connects: string[] = []
  for (const e of file.edges) {
    const from = steps.get(e.source)
    const to = steps.get(e.target)
    if (!from || !to) continue
    let pts: [number, number][]
    let mid: [number, number]
    if (boxed) {
      const a = place.get(e.source)!
      const b = place.get(e.target)!
      const was = e.metadata?.path as [number, number][] | undefined
      // the line as it was drawn, if it still runs between these two boxes; otherwise straight between their centres
      const touches = (q: [number, number], box: Box) => q[0] >= box.x - 0.35 && q[0] <= box.x + box.w + 0.35 && q[1] >= box.y - 0.35 && q[1] <= box.y + box.h + 0.35
      const same = was && was.length > 1 && touches(was[0]!, a) && touches(was[was.length - 1]!, b)
      const centre = (q: Box): [number, number] => [q.x + q.w / 2, q.y + q.h / 2]
      pts = (same ? was! : [centre(a), centre(b)]).map(([x, y]) => [x, y + lift] as [number, number])
      const half = Math.floor((pts.length - 1) / 2)
      mid = [(pts[half]![0] + pts[half + 1]![0]) / 2, (pts[half]![1] + pts[half + 1]![1]) / 2]
    } else {
      const r = route(L.at.get(e.source)!, L.at.get(e.target)!)
      pts = r.pts.map((q) => [X(q.x), Y(q.y) + lift] as [number, number])
      mid = [X(r.mid.x), Y(r.mid.y) + lift]
    }
    const w = wire({ from: from.name, to: to.name, pts, mid, text: e.label ?? e.condition })
    wireXml.push(w.xml)
    wireShape.set(e.id, w.id)
    connects.push(`<Connect FromSheet="${w.id}" FromCell="BeginX" FromPart="9" ToSheet="${from.id}" ToCell="PinX" ToPart="3"/>`)
    connects.push(`<Connect FromSheet="${w.id}" FromCell="EndX" FromPart="12" ToSheet="${to.id}" ToCell="PinX" ToPart="3"/>`)
  }
  for (const c of callouts) {
    const centre = (q: Box): [number, number] => [q.x + q.w / 2, q.y + q.h / 2]
    const pts = (c.path && c.path.length > 1 ? c.path : [centre(c.a), centre(c.b)]).map(([x, y]) => [x, y + lift] as [number, number])
    const w = wire({ from: c.from.name, to: c.to.name, pts, mid: pts[0]! })
    wireXml.push(w.xml)
    connects.push(`<Connect FromSheet="${w.id}" FromCell="BeginX" FromPart="9" ToSheet="${c.from.id}" ToCell="PinX" ToPart="3"/>`)
    connects.push(`<Connect FromSheet="${w.id}" FromCell="EndX" FromPart="12" ToSheet="${c.to.id}" ToCell="PinX" ToPart="3"/>`)
  }
  // the change-log notes, to be comments on the shape a note is about, or on the page
  const shapeFor = (t: ExportNote['target']): number | undefined => {
    const id = t.id ?? ''
    return t.kind === 'step' ? steps.get(id)?.id : t.kind === 'link' ? wireShape.get(id) : t.kind === 'lane' ? laneShape.get(id) : undefined
  }
  const newest = notes.reduce((m, n) => (n.at && n.at > m ? n.at : m), '')
  const fallbackDate = opts.now ?? (newest || '2000-01-01T00:00:00Z')
  const comments: PageNote[] = notes.map((note) => {
    const shape = shapeFor(note.target)
    const head = `${note.version} · ${shape === undefined && note.subject ? `${note.subject}: ` : ''}${note.about}`
    return { ...(shape === undefined ? {} : { shape }), date: stamp(note.at, fallbackDate), text: `${head}\n${note.text}` }
  })
  const shapes = [...laneXml, ...wireXml, ...stepXml, ...extras]
  return {
    xml: `<PageContents ${NS}><Shapes>${shapes.join('')}</Shapes>${connects.length ? `<Connects>${connects.join('')}</Connects>` : ''}</PageContents>`,
    width: right,
    height: top + lift,
    comments,
  }
}

/** The pages as a .vsdx package, with the comments (one entry each, already written) that go with them. */
function packDrawing(pages: { name: string; xml: string; width: number; height: number }[], commentXml: string[]): Uint8Array {
  const CT = 'application/vnd.ms-visio'
  const override = (part: string, type: string) => `<Override PartName="${part}" ContentType="${type}"/>`
  const rels = (...items: [string, string, string][]) => `${PROLOG}<Relationships xmlns="${PKG}">${items.map(([id, type, target]) => `<Relationship Id="${id}" Type="${type}" Target="${target}"/>`).join('')}</Relationships>`
  const parts: Record<string, string> = {
    '[Content_Types].xml': `${PROLOG}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${override('/visio/document.xml', `${CT}.drawing.main+xml`)}${override('/visio/masters/masters.xml', `${CT}.masters+xml`)}${override('/visio/masters/master1.xml', `${CT}.master+xml`)}${override('/visio/pages/pages.xml', `${CT}.pages+xml`)}${pages.map((_, i) => override(`/visio/pages/page${i + 1}.xml`, `${CT}.page+xml`)).join('')}${commentXml.length ? override('/visio/comments.xml', `${CT}.comments+xml`) : ''}</Types>`,
    '_rels/.rels': rels(['rId1', `${REL}/document`, 'visio/document.xml']),
    'visio/document.xml': `${PROLOG}<VisioDocument ${NS}><DocumentSettings TopPage="0" DefaultTextStyle="0" DefaultLineStyle="0" DefaultFillStyle="0"><GlueSettings>9</GlueSettings><SnapSettings>65847</SnapSettings><SnapExtensions>34</SnapExtensions><SnapAngles/><DynamicGridEnabled>1</DynamicGridEnabled><ProtectStyles>0</ProtectStyles><ProtectShapes>0</ProtectShapes><ProtectMasters>0</ProtectMasters><ProtectBkgnds>0</ProtectBkgnds></DocumentSettings><StyleSheets><StyleSheet ID="0" Name="No Style" NameU="No Style"><Cell N="EnableLineProps" V="1"/><Cell N="EnableFillProps" V="1"/><Cell N="EnableTextProps" V="1"/><Cell N="HideForApply" V="0"/><Cell N="LineWeight" V="0.01041666666666667"/><Cell N="LineColor" V="0"/><Cell N="LinePattern" V="1"/><Cell N="FillForegnd" V="1"/><Cell N="FillPattern" V="1"/></StyleSheet></StyleSheets></VisioDocument>`,
    'visio/_rels/document.xml.rels': rels(['rId1', `${REL}/masters`, 'masters/masters.xml'], ['rId2', `${REL}/pages`, 'pages/pages.xml'], ...(commentXml.length ? [['rId3', `${REL}/comments`, 'comments.xml'] as [string, string, string]] : [])),
    'visio/masters/masters.xml': `${PROLOG}<Masters ${NS}><Master ID="2" NameU="Dynamic connector" IsCustomNameU="1" Name="Dynamic connector" IsCustomName="1" Prompt="This connector automatically routes between the shapes it connects." IconSize="1" AlignName="2" MatchByName="1" IconUpdate="0" UniqueID="{002A9508-0000-0000-8E40-00608CF305B2}" BaseID="{F7290A45-E3AD-11D2-AE4F-006008C9F5A9}" PatternFlags="0" Hidden="0" MasterType="0"><PageSheet LineStyle="0" FillStyle="0" TextStyle="0"><Cell N="PageWidth" V="3.93701"/><Cell N="PageHeight" V="3.93701"/><Cell N="PageScale" V="1"/><Cell N="DrawingScale" V="1"/>${LAYER}</PageSheet><Rel r:id="rId1"/></Master></Masters>`,
    'visio/masters/_rels/masters.xml.rels': rels(['rId1', `${REL}/master`, 'master1.xml']),
    'visio/masters/master1.xml': `${PROLOG}<MasterContents ${NS}><Shapes>${CONNECTOR_MASTER}</Shapes></MasterContents>`,
    'visio/pages/pages.xml': `${PROLOG}<Pages ${NS}>${pages.map((pg, i) => `<Page ID="${i}" Name="${esc(pg.name)}" NameU="Page-${i + 1}" ViewScale="-1"><PageSheet LineStyle="0" FillStyle="0" TextStyle="0"><Cell N="PageWidth" V="${f(pg.width)}"/><Cell N="PageHeight" V="${f(pg.height)}"/><Cell N="PageScale" V="1"/><Cell N="DrawingScale" V="1"/>${LAYER}</PageSheet><Rel r:id="rId${i + 1}"/></Page>`).join('')}</Pages>`,
    'visio/pages/_rels/pages.xml.rels': rels(...pages.map((_, i): [string, string, string] => [`rId${i + 1}`, `${REL}/page`, `page${i + 1}.xml`])),
  }
  pages.forEach((pg, i) => {
    parts[`visio/pages/_rels/page${i + 1}.xml.rels`] = rels(['rId1', `${REL}/master`, '../masters/master1.xml'])
    parts[`visio/pages/page${i + 1}.xml`] = PROLOG + pg.xml
  })
  if (commentXml.length) {
    parts['visio/comments.xml'] = `${PROLOG}<Comments ${NS} ShowCommentTags="1"><AuthorList><AuthorEntry ID="1" Name="${COMMENT_AUTHOR.name}" Initials="${COMMENT_AUTHOR.initials}"/></AuthorList><CommentList>${commentXml.join('')}</CommentList></Comments>`
  }
  const files: Record<string, Uint8Array> = {}
  for (const [name, xml] of Object.entries(parts)) files[name] = strToU8(xml)
  return zipSync(files, { level: 6, mtime: Date.UTC(2000, 0, 1) })
}
