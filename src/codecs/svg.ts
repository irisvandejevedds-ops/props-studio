// The diagram as a standalone SVG picture (and, in the browser, a PNG made from it).
import { NODE_H, NODE_W, layout } from '../layout'
import { hopsOf, pathOf, routes } from '../route'
import { shownLegend } from '../legend'
import { drawnShape, lookOf, type LegendItem, type Point, type ProcessFile, type ShapeKind } from '../types'

export interface SvgOptions {
  theme?: 'light' | 'dark'
  /** print the process name above the diagram */
  title?: boolean
}

const PALETTE = {
  light: { bg: '#ffffff', lane: '#f4f6f8', odd: '#e9eef2', line: '#c5cfd8', ink: '#17212b', muted: '#576573', node: '#ffffff', accent: '#0b6e75' },
  dark: { bg: '#11171d', lane: '#161e26', odd: '#1b2530', line: '#31404d', ink: '#e6edf3', muted: '#9babb8', node: '#1a232c', accent: '#55c5cb' },
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

/** Breaks a label into at most `lines` lines of about `chars` characters. */
export function wrap(text: string, chars = 18, lines = 3): string[] {
  const out: string[] = []
  let cur = ''
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const w = word.length > chars ? `${word.slice(0, chars - 1)}…` : word
    if (!cur) cur = w
    else if ((cur + ' ' + w).length <= chars) cur += ' ' + w
    else (out.push(cur), (cur = w))
  }
  if (cur) out.push(cur)
  if (out.length > lines) {
    out.length = lines
    out[lines - 1] = out[lines - 1].replace(/.{0,2}$/, '…')
  }
  return out.length ? out : ['']
}

const hexColor = (s: string | undefined) => (s && /^#[0-9a-f]{3,8}$/i.test(s) ? s : undefined)

/** The outline of a step or a legend swatch, in the shape its look asks for. */
function outline(shape: ShapeKind | undefined, x: number, y: number, w: number, h: number, paint: string): string | undefined {
  if (shape === 'subprocess') {
    const d = Math.min(8, w / 6)
    return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="2" ${paint}/><path d="M${x + d},${y} v${h} M${x + w - d},${y} v${h}" ${paint}/>`
  }
  if (shape === 'database') {
    const r = Math.min(8, h / 5)
    return `<path d="M${x},${y + r} a${w / 2},${r} 0 0 1 ${w},0 v${h - 2 * r} a${w / 2},${r} 0 0 1 ${-w},0 z" ${paint}/><path d="M${x},${y + r} a${w / 2},${r} 0 0 0 ${w},0" fill="none" ${paint.replace(/fill="[^"]*"/, '')}/>`
  }
  if (shape === 'document') {
    const d = Math.min(8, h / 5)
    return `<path d="M${x},${y} h${w} v${h - d} q${-w / 4},${-d} ${-w / 2},0 t${-w / 2},0 z" ${paint}/>`
  }
  return undefined
}


/** Places the legend entries in rows no wider than `width`. */
function keyRows(legend: LegendItem[], width: number): { item: LegendItem; x: number; y: number }[] {
  let x = 0
  let y = 0
  return legend.map((item) => {
    const w = 34 + item.label.length * 6.4 + 18
    if (x && x + w > width) (x = 0), (y += 22)
    const at = { item, x, y }
    x += w
    return at
  })
}

export function toSvg(file: ProcessFile, opts: SvgOptions = {}): { text: string; width: number; height: number } {
  const c = PALETTE[opts.theme ?? 'light']
  const L = layout(file)
  const pad = 24
  const head = opts.title ? 34 : 0
  const bottomMargin = 16
  const topLoops = 30 // room for links that loop over the top
  const width = Math.ceil(L.width + pad * 2)
  const legend = shownLegend(file)
  const key = legend.length ? keyRows(legend, L.width) : []
  const keyHeight = key.length ? key[key.length - 1]!.y + 26 : 0
  const height = Math.ceil(L.height + pad * 2 + head + topLoops + bottomMargin + keyHeight)
  const font = `font-family="IBM Plex Sans, Segoe UI, Helvetica, Arial, sans-serif"`
  const out: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(file.name ?? file.id)}">`,
    `<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="${c.muted}"/></marker></defs>`,
    `<rect width="100%" height="100%" fill="${c.bg}"/>`,
  ]
  if (opts.title) out.push(`<text x="${pad}" y="${pad + 12}" ${font} font-size="18" font-weight="600" fill="${c.ink}">${esc(file.title ?? file.name ?? file.id)}</text>`)
  out.push(`<g transform="translate(${pad},${pad + head + topLoops})">`)
  L.bands.forEach((b, i) => {
    const color = (file.lanes?.find((l) => l.id === b.id)?.metadata?.color as string | undefined)?.match(/^#[0-9a-f]{3,8}$/i)?.[0]
    out.push(`<rect x="0" y="${b.y}" width="${L.width}" height="${b.h}" fill="${i % 2 ? c.odd : c.lane}"/>`)
    if (color) out.push(`<rect x="0" y="${b.y}" width="${L.width}" height="${b.h}" fill="${color}" fill-opacity="0.16"/>`)
    out.push(`<line x1="0" x2="${L.width}" y1="${b.y + b.h}" y2="${b.y + b.h}" stroke="${c.line}"/>`)
    out.push(`<line x1="28" x2="28" y1="${b.y}" y2="${b.y + b.h}" stroke="${c.line}"/>`)
    out.push(`<text transform="translate(14,${b.y + b.h / 2}) rotate(-90)" text-anchor="middle" dominant-baseline="central" ${font} font-size="12" font-weight="600" fill="${c.muted}">${esc(wrap(b.name, Math.max(8, Math.floor(b.h / 8)), 1)[0])}</text>`)
  })
  // groups first, as frames behind everything inside them
  for (const n of file.nodes) {
    const f = L.size.get(n.id)
    if (!f) continue
    const p = L.at.get(n.id)!
    out.push(`<rect x="${p.x}" y="${p.y}" width="${f.w}" height="${f.h}" rx="8" fill="none" stroke="${c.muted}" stroke-dasharray="5 4"/>`)
    out.push(`<text x="${p.x + f.w / 2}" y="${p.y + 13}" text-anchor="middle" ${font} font-size="11" fill="${c.muted}">${esc(n.label)}</text>`)
  }
  const lines = routes(file)
  const hops = hopsOf(lines)
  for (const e of file.edges) {
    const points = lines.get(e.id)
    if (!points) continue
    const { d, mid } = pathOf(points, 7, hops.get(e.id))
    out.push(`<path d="${d}" fill="none" stroke="${c.muted}" stroke-width="1.5" marker-end="url(#arrow)"/>`)
    const text = e.label ?? e.condition
    if (text) {
      const w = Math.min(120, text.length * 6.4 + 12)
      out.push(`<rect x="${mid.x - w / 2}" y="${mid.y - 9}" width="${w}" height="18" rx="4" fill="${c.bg}" stroke="${c.line}"/>`)
      out.push(`<text x="${mid.x}" y="${mid.y}" text-anchor="middle" dominant-baseline="central" ${font} font-size="11" fill="${c.ink}">${esc(wrap(text, 18, 1)[0])}</text>`)
    }
  }
  for (const n of file.nodes) {
    if (L.size.has(n.id)) continue
    const p = L.at.get(n.id)!
    const cx = p.x + NODE_W / 2
    const cy = p.y + NODE_H / 2
    const look = lookOf(n)
    const tint = hexColor(look.color)
    const fill = tint ?? c.node
    const ink = tint ? '#17212b' : c.ink
    const diamond = drawnShape(n) === 'decision'
    const shaped = diamond ? undefined : outline(look.shape, p.x, p.y, NODE_W, NODE_H, `fill="${fill}" stroke="${c.muted}" stroke-width="1.5"`)
    if (diamond) {
      const pts = [[0.14, 0], [0.86, 0], [1, 0.5], [0.86, 1], [0.14, 1], [0, 0.5]].map(([x, y]) => `${p.x + x * NODE_W},${p.y + y * NODE_H}`).join(' ')
      out.push(`<polygon points="${pts}" fill="${fill}" stroke="${c.muted}" stroke-width="1.5"/>`)
    } else if (shaped) {
      out.push(shaped)
    } else {
      const rx = look.shape !== 'task' && (look.shape === 'terminator' || n.type === 'start' || n.type === 'end') ? NODE_H / 2 : 6
      out.push(`<rect x="${p.x}" y="${p.y}" width="${NODE_W}" height="${NODE_H}" rx="${rx}" fill="${fill}" stroke="${n.type === 'end' ? c.ink : c.muted}" stroke-width="${n.type === 'end' ? 2.5 : 1.5}"/>`)
    }
    const lines = wrap(n.label || n.id)
    const first = cy - ((lines.length - 1) * 16) / 2
    out.push(`<text text-anchor="middle" dominant-baseline="central" ${font} font-size="13" font-weight="500" fill="${ink}">${lines.map((t, i) => `<tspan x="${cx}" y="${first + i * 16}">${esc(t)}</tspan>`).join('')}</text>`)
  }
  for (const k of key) {
    const x = k.x
    const y = L.height + 14 + k.y
    const paint = `fill="${hexColor(k.item.color) ?? c.node}" stroke="${c.muted}" stroke-width="1"`
    out.push(outline(k.item.shape, x, y, 26, 16, paint) ?? `<rect x="${x}" y="${y}" width="26" height="16" rx="${k.item.shape === 'terminator' ? 8 : 3}" ${paint}/>`)
    out.push(`<text x="${x + 34}" y="${y + 8}" dominant-baseline="central" ${font} font-size="11" fill="${c.ink}">${esc(k.item.label)}</text>`)
  }
  out.push('</g></svg>')
  return { text: out.join('\n') + '\n', width, height }
}
