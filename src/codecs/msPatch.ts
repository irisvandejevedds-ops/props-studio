// Writes edits into the Microsoft files a process was imported from, leaving everything else in them alone. Each function
// is given the original file and two views of it (as imported, and as it is now); only what differs between the two views
// is written. With no differences the original bytes are returned untouched.
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import type { ProcessFile, Step } from '../types'
import { lookOf } from '../types'
import type { DocBlock } from './docx'
import { vsdxPages, type VShape } from './vsdx'
import { colIndex, colName, parseRef, readXlsx } from './xlsx'

export interface Patched { bytes: Uint8Array; changes: string[]; warnings: string[] }

const esc = (s: string) => s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!)
const collapse = (s: string) => s.replace(/\s+/g, ' ').trim()
const attr = (tag: string, name: string) => new RegExp(`\\s${name}=(?:"([^"]*)"|'([^']*)')`).exec(tag)?.slice(1).find((v) => v !== undefined)

/** Where the element starting at `at` ends (the index just past its closing tag). */
function endOf(xml: string, at: number): number {
  const name = /^<([^\s/>]+)/.exec(xml.slice(at, at + 80))![1]!
  const tags = new RegExp(`<${name}(?=[\\s/>])[^>]*?(/?)>|</${name}\\s*>`, 'g')
  tags.lastIndex = at
  let depth = 0
  for (let m = tags.exec(xml); m; m = tags.exec(xml)) {
    if (m[0].startsWith('</')) depth--
    else if (m[1] !== '/') depth++
    if (depth === 0) return tags.lastIndex
  }
  throw new Error(`Unclosed <${name}> in the original file.`)
}

/** Rebuilds a package with some parts replaced; the other parts keep their content. */
function repack(parts: Record<string, Uint8Array>, changed: Map<string, string>): Uint8Array {
  const out: Record<string, Uint8Array> = { ...parts }
  for (const [name, xml] of changed) out[name] = strToU8(xml)
  return zipSync(out, { level: 6 })
}

// ---- Excel ----

const LETTERS_ONLY = /^[RACI](\s*[/,]\s*[RACI])*$/

function sheetPaths(parts: Record<string, Uint8Array>): Map<string, string> {
  const rels = new Map<string, string>()
  for (const [tag] of strFromU8(parts['xl/_rels/workbook.xml.rels']!).matchAll(/<Relationship\b[^>]*>/g)) rels.set(attr(tag, 'Id')!, attr(tag, 'Target')!)
  const out = new Map<string, string>()
  for (const [tag] of strFromU8(parts['xl/workbook.xml']!).matchAll(/<sheet\b[^>]*>/g)) {
    const target = rels.get(attr(tag, 'r:id') ?? '')
    if (target) out.set(attr(tag, 'name')!.replace(/&amp;/g, '&'), target.startsWith('/') ? target.slice(1) : `xl/${target}`)
  }
  return out
}

const cellAt = (xml: string, ref: string) => new RegExp(`<c r="${ref}"(?=[\\s/>])[^>]*?(?:/>|>[\\s\\S]*?</c>)`).exec(xml)

/** Writes one value into a sheet, keeping the cell's own dressing unless `style` says otherwise. */
function setCell(xml: string, ref: string, value: string | number | boolean | undefined, style: string | undefined): string {
  const { r, c } = parseRef(ref)
  const found = cellAt(xml, ref)
  const s = style ?? (found ? attr(found[0].slice(0, found[0].indexOf('>') + 1), 's') : undefined)
  const head = `<c r="${ref}"${s ? ` s="${s}"` : ''}`
  const cell = value === undefined || value === '' ? `${head}/>` : typeof value === 'number' ? `${head}><v>${value}</v></c>` : typeof value === 'boolean' ? `${head} t="b"><v>${value ? 1 : 0}</v></c>` : `${head} t="inlineStr"><is><t xml:space="preserve">${esc(value)}</t></is></c>`
  if (found) return xml.slice(0, found.index) + cell + xml.slice(found.index + found[0].length)
  const row = new RegExp(`<row r="${r}"(?=[\\s/>])[^>]*?(/?)>`).exec(xml)
  if (row) {
    if (row[1] === '/') return xml.slice(0, row.index) + row[0].slice(0, -2) + `>${cell}</row>` + xml.slice(row.index + row[0].length)
    const from = row.index + row[0].length
    const to = xml.indexOf('</row>', from)
    const next = [...xml.slice(from, to).matchAll(/<c r="([A-Z]+)\d+"/g)].find((m) => colIndex(m[1]!) > c)
    const at = next ? from + next.index : to
    return xml.slice(0, at) + cell + xml.slice(at)
  }
  const added = `<row r="${r}">${cell}</row>`
  const later = [...xml.matchAll(/<row r="(\d+)"/g)].find((m) => Number(m[1]) > r)
  if (later) return xml.slice(0, later.index) + added + xml.slice(later.index)
  return xml.includes('</sheetData>') ? xml.replace('</sheetData>', () => `${added}</sheetData>`) : xml.replace('<sheetData/>', () => `<sheetData>${added}</sheetData>`)
}

export function patchXlsx(original: Uint8Array, before: Uint8Array, after: Uint8Array): Patched {
  const a = readXlsx(before)
  const b = readXlsx(after)
  const changes: string[] = []
  const warnings: string[] = []
  const edits: { sheet: number; ref: string; value: string | number | boolean | undefined }[] = []
  b.forEach((sheet, i) => {
    const was = new Map((a[i]?.cells ?? []).map((c) => [`${colName(c.c)}${c.r}`, c.v]))
    const now = new Map(sheet.cells.map((c) => [`${colName(c.c)}${c.r}`, c.v]))
    for (const ref of new Set([...was.keys(), ...now.keys()])) if (was.get(ref) !== now.get(ref)) edits.push({ sheet: i, ref, value: now.get(ref) })
    if ([...(a[i]?.merges ?? [])].sort().join() !== [...(sheet.merges ?? [])].sort().join()) warnings.push(`Merged cells changed on "${sheet.name}"; the original merges were kept.`)
  })
  if (!edits.length) return { bytes: original, changes, warnings }

  const parts = unzipSync(original)
  const paths = sheetPaths(parts)
  const originals = readXlsx(original)
  const changed = new Map<string, string>()
  for (const e of edits) {
    const name = originals[e.sheet]?.name
    const path = name === undefined ? undefined : paths.get(name)
    if (!path) {
      warnings.push(`${e.ref}: the original workbook has no sheet to write it to.`)
      continue
    }
    let xml = changed.get(path) ?? strFromU8(parts[path]!)
    const { r, c } = parseRef(e.ref)
    // a letter takes the colour that letter has elsewhere; a cleared cell looks like its empty neighbours; a new cell
    // is dressed like the one above it
    const styleOf = (ref: string) => {
      const m = cellAt(strFromU8(parts[path]!), ref)
      return m ? attr(m[0].slice(0, m[0].indexOf('>') + 1), 's') : undefined
    }
    const cells = originals[e.sheet]!.cells
    const nearest = (ok: (x: (typeof cells)[number]) => boolean) => cells.filter(ok).sort((x, y) => Math.abs(x.r - r) + Math.abs(x.c - c) * 5 - (Math.abs(y.r - r) + Math.abs(y.c - c) * 5))[0]
    let style: string | undefined
    if (typeof e.value === 'string' && LETTERS_ONLY.test(e.value)) {
      const like = nearest((x) => x.v === e.value)
      if (like) style = styleOf(`${colName(like.c)}${like.r}`)
    } else if (e.value === undefined && LETTERS_ONLY.test(String(cells.find((x) => x.r === r && x.c === c)?.v ?? ''))) {
      for (let k = c - 1; k > 0 && !style; k--) if (!cells.some((x) => x.r === r && x.c === k)) style = styleOf(`${colName(k)}${r}`)
    }
    if (style === undefined && !cellAt(xml, e.ref) && r > 1) style = styleOf(`${colName(c)}${r - 1}`)
    xml = setCell(xml, e.ref, e.value, style)
    changed.set(path, xml)
    changes.push(`${name}!${e.ref}: ${e.value === undefined ? '(cleared)' : JSON.stringify(e.value)}`)
  }
  return { bytes: repack(parts, changed), changes, warnings }
}

// ---- Word ----

/** The paragraphs and tables of the body, as stretches of the XML. */
function bodyElements(xml: string): { start: number; end: number; name: string }[] {
  let at = xml.indexOf('<w:body>') + '<w:body>'.length
  const out: { start: number; end: number; name: string }[] = []
  while (true) {
    at = xml.indexOf('<', at)
    if (at < 0 || xml.startsWith('</w:body>', at)) return out
    const name = /^<([^\s/>]+)/.exec(xml.slice(at, at + 80))?.[1] ?? ''
    const end = endOf(xml, at)
    if (name === 'w:p' || name === 'w:tbl') out.push({ start: at, end, name })
    at = end
  }
}

function withText(paragraph: string, text: string): string {
  const open = /^<w:p(?=[\s/>])[^>]*?\/?>/.exec(paragraph)![0].replace(/\/>$/, '>')
  const ppr = /<w:pPr>[\s\S]*?<\/w:pPr>|<w:pPr\/>/.exec(paragraph)?.[0] ?? ''
  const run = /<w:r[\s>][\s\S]*?<\/w:r>/.exec(paragraph)?.[0] ?? ''
  const rpr = /<w:rPr>[\s\S]*?<\/w:rPr>/.exec(run)?.[0] ?? ''
  const body = text
    .split(/(\n|\t)/)
    .map((s) => (s === '\n' ? '<w:br/>' : s === '\t' ? '<w:tab/>' : s ? `<w:t xml:space="preserve">${esc(s)}</w:t>` : ''))
    .join('')
  return `${open}${ppr}<w:r>${rpr}${body}</w:r></w:p>`
}

export function patchDocx(original: Uint8Array, before: DocBlock[], after: DocBlock[]): Patched {
  const key = (b: DocBlock) => JSON.stringify(b)
  const a = before.map(key)
  const b = after.map(key)
  if (a.join('\n') === b.join('\n')) return { bytes: original, changes: [], warnings: [] }
  const changes: string[] = []
  const warnings: string[] = []
  const parts = unzipSync(original)
  const xml = strFromU8(parts['word/document.xml']!)
  const els = bodyElements(xml)
  // the longest run of blocks both sides share tells which were reworded, added or removed
  const lcs = Array.from({ length: a.length + 1 }, () => Array<number>(b.length + 1).fill(0))
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!)
  const out: string[] = []
  let i = 0
  let j = 0
  let last = ''
  while (i < a.length || j < b.length) {
    const el = els[i]
    const chunk = el ? xml.slice(el.start, el.end) : ''
    const nb = after[j]
    if (i < a.length && j < b.length && a[i] === b[j]) {
      out.push(chunk)
      if (before[i]!.kind === 'p') last = chunk
      i++
      j++
    } else if (i < a.length && j < b.length && before[i]!.kind === 'p' && nb!.kind === 'p' && lcs[i + 1]![j + 1] === lcs[i]![j]) {
      out.push(withText(chunk, nb!.text))
      changes.push(`reworded: ${JSON.stringify(nb!.text)}`)
      i++
      j++
    } else if (j >= b.length || (i < a.length && lcs[i + 1]![j]! >= lcs[i]![j + 1]!)) {
      changes.push(`removed block ${i + 1}`)
      i++
    } else {
      if (nb!.kind === 'p') {
        out.push(withText(last || '<w:p>', nb!.text))
        changes.push(`added: ${JSON.stringify(nb!.text)}`)
      } else warnings.push('A table added to the document was not written.')
      j++
    }
  }
  const first = els[0]?.start ?? xml.indexOf('</w:body>')
  const rest = els.length ? xml.slice(els[els.length - 1]!.end) : xml.slice(first)
  // anything between the blocks (bookmarks and the like) stays in front of them
  let gaps = ''
  for (let k = 1; k < els.length; k++) gaps += xml.slice(els[k - 1]!.end, els[k]!.start)
  return { bytes: repack(parts, new Map([['word/document.xml', xml.slice(0, first) + gaps + out.join('') + rest]])), changes, warnings }
}

// ---- Visio ----

const shapeAt = (xml: string, id: string): { start: number; end: number } | undefined => {
  const m = new RegExp(`<Shape(?=\\s)[^>]*?\\sID=(["'])${id}\\1`).exec(xml)
  return m ? { start: m.index, end: endOf(xml, m.index) } : undefined
}

/** Replaces the words of one shape, keeping the character and paragraph formatting they start with. */
function setText(xml: string, id: string, text: string): string {
  const at = shapeAt(xml, id)
  if (!at) return xml
  let shape = xml.slice(at.start, at.end)
  // a group's own text is outside the list of its members
  const from = shape.indexOf('<Shapes>')
  const to = from < 0 ? -1 : shape.lastIndexOf('</Shapes>') + '</Shapes>'.length
  const members = from < 0 ? '' : shape.slice(from, to)
  if (members) shape = shape.slice(0, from) + '\u0000' + shape.slice(to)
  const old = /<Text>([\s\S]*?)<\/Text>|<Text\/>/.exec(shape)
  const marks = old?.[1] ? /^(\s*<(?:cp|pp|tp)\b[^>]*\/>)*/.exec(old[1])![0] : ''
  const next = `<Text>${marks}${esc(text)}</Text>`
  shape = old ? shape.slice(0, old.index) + next + shape.slice(old.index + old[0].length) : shape.replace(/<\/Shape>$/, () => `${next}</Shape>`)
  return xml.slice(0, at.start) + shape.replace('\u0000', () => members) + xml.slice(at.end)
}

function setFill(xml: string, id: string, color: string): string {
  const at = shapeAt(xml, id)
  if (!at) return xml
  let shape = xml.slice(at.start, at.end)
  const cell = `<Cell N='FillForegnd' V='${color}'/>`
  shape = /<Cell N=(["'])FillForegnd\1[^>]*\/>/.test(shape) ? shape.replace(/<Cell N=(["'])FillForegnd\1[^>]*\/>/, () => cell) : shape.replace(/^<Shape[^>]*>/, (m) => m + cell)
  return xml.slice(0, at.start) + shape + xml.slice(at.end)
}

function removeShape(xml: string, id: string): string {
  const at = shapeAt(xml, id)
  const without = at ? xml.slice(0, at.start) + xml.slice(at.end) : xml
  return without.replace(new RegExp(`<Connect(?=\\s)[^>]*?\\s(?:FromSheet|ToSheet)=(["'])${id}\\1[^>]*/>`, 'g'), '')
}

const addShape = (xml: string, shape: string) => {
  const at = xml.includes('<Connects>') ? xml.lastIndexOf('</Shapes>', xml.indexOf('<Connects>')) : xml.lastIndexOf('</Shapes>')
  return xml.slice(0, at) + shape + xml.slice(at)
}
const addConnects = (xml: string, items: string) =>
  xml.includes('</Connects>') ? xml.replace('</Connects>', () => `${items}</Connects>`) : xml.replace('</PageContents>', () => `<Connects>${items}</Connects></PageContents>`)

const shapeOf = (n: Step) => n.metadata?.shape as string | undefined
const lineOf = (e: { metadata?: Record<string, unknown> }) => e.metadata?.line as string | undefined

function plainConnector(id: number, a: VShape, b: VShape, text: string): string {
  const c = (s: VShape): [number, number] => [s.x + s.w / 2, s.y + s.h / 2]
  const [bx, by] = c(a)
  const [ex, ey] = c(b)
  const cell = (n: string, v: number | string) => `<Cell N="${n}" V="${v}"/>`
  return `<Shape ID="${id}" Type="Shape" NameU="Dynamic connector.${id}">${cell('PinX', (bx + ex) / 2)}${cell('PinY', (by + ey) / 2)}${cell('Width', ex - bx)}${cell('Height', ey - by)}${cell('LocPinX', (ex - bx) / 2)}${cell('LocPinY', (ey - by) / 2)}${cell('BeginX', bx)}${cell('BeginY', by)}${cell('EndX', ex)}${cell('EndY', ey)}${cell('ObjType', 2)}${cell('EndArrow', 4)}${cell('LinePattern', 1)}${cell('LineWeight', 0.0104)}${cell('LineColor', '#000000')}<Section N="Geometry" IX="0">${cell('NoFill', 1)}<Row T="MoveTo" IX="1">${cell('X', 0)}${cell('Y', 0)}</Row><Row T="LineTo" IX="2">${cell('X', ex - bx)}${cell('Y', ey - by)}</Row></Section>${text ? `<Text>${esc(text)}</Text>` : ''}</Shape>`
}

/**
 * `before` and `after` are the processes in page order, `generated` the drawing this app would make of `after` (new steps
 * are copied from it).
 */
export function patchVsdx(original: Uint8Array, before: ProcessFile[], after: ProcessFile[], generated: Uint8Array): Patched {
  const changes: string[] = []
  const warnings: string[] = []
  const parts = unzipSync(original)
  const pages = vsdxPages(original)
  const made = vsdxPages(generated)
  const madeParts = unzipSync(generated)
  const changed = new Map<string, string>()

  after.forEach((file, i) => {
    const was = before[i]
    const page = pages[i]
    if (!was || !page) {
      warnings.push(`${file.name ?? file.id}: there is no page for it in the original drawing, so it was not written.`)
      return
    }
    const start = strFromU8(parts[page.path]!)
    let xml = start
    const where = file.name ?? file.id
    const note = (s: string) => changes.push(`${where}: ${s}`)
    const byId = new Map(page.shapes.map((s) => [s.id, s]))
    let top = Math.max(0, ...page.shapes.map((s) => Number(s.id) || 0))
    const textShape = (id: string) => (byId.get(id)?.text ? id : page.shapes.find((s) => s.parent?.id === id && s.text)?.id ?? id)
    /** The shape carrying these words, when the words are all there is to go by. */
    const saying = (text: string) => page.shapes.find((s) => collapse(s.text) === collapse(text))
    const reword = (old: string, next: string, what: string) => {
      const s = saying(old)
      if (s) {
        xml = setText(xml, s.id, next)
        note(`${what} is now ${JSON.stringify(next)}`)
      } else warnings.push(`${where}: could not find ${what} ${JSON.stringify(old)} in the drawing.`)
    }

    if (was.title && file.title !== was.title) reword(was.title, file.title ?? '', 'the title')
    const oldKey = was.legend ?? []
    const newKey = file.legend ?? []
    if (oldKey.length === newKey.length) oldKey.forEach((l, k) => l.label !== newKey[k]!.label && reword(l.label, newKey[k]!.label, 'a legend entry'))
    if (JSON.stringify(oldKey.map((l) => [l.shape, l.color])) !== JSON.stringify(newKey.map((l) => [l.shape, l.color]))) warnings.push(`${where}: changes to the legend's shapes, colours or number of entries were not written to Visio.`)

    const wasNodes = new Map(was.nodes.map((n) => [n.id, n]))
    const nowNodes = new Map(file.nodes.map((n) => [n.id, n]))
    const sheetOfStep = new Map<string, string>()
    for (const n of file.nodes) if (shapeOf(n)) sheetOfStep.set(n.id, shapeOf(n)!)

    for (const n of was.nodes) {
      if (nowNodes.has(n.id)) continue
      const id = shapeOf(n)
      if (!id) continue
      // its connectors go with it
      for (const c of page.connects) if (c.to === id) xml = removeShape(xml, c.line)
      xml = removeShape(xml, id)
      note(`removed ${JSON.stringify(n.label)}`)
    }

    const oldNotes = new Set(was.nodes.flatMap((n) => (n.notes ?? '').split('\n')).filter(Boolean))
    const newNotes = new Set(file.nodes.flatMap((n) => (n.notes ?? '').split('\n')).filter(Boolean))
    for (const n of file.nodes) {
      const old = wasNodes.get(n.id)
      if (!old) {
        const src = made[i]?.shapes.find((s) => s.data['Step ID'] === n.id)
        const at = src && shapeAt(strFromU8(madeParts[made[i]!.path]!), src.id)
        if (!src || !at) {
          warnings.push(`${where}: could not draw the new step ${JSON.stringify(n.label)}.`)
          continue
        }
        const id = ++top
        xml = addShape(xml, strFromU8(madeParts[made[i]!.path]!).slice(at.start, at.end).replace(/ ID="\d+"/, ` ID="${id}"`).replace(/ (Name|NameU)="([^"]*?)\.\d+"/g, ` $1="$2.${id}"`))
        byId.set(String(id), { ...src, id: String(id) })
        sheetOfStep.set(n.id, String(id))
        note(`added ${JSON.stringify(n.label)} (check where it sits)`)
        continue
      }
      const id = shapeOf(old)
      if (!id) continue
      if (n.label !== old.label && n.metadata?.kind !== 'junction' && n.metadata?.kind !== 'group') {
        xml = setText(xml, textShape(id), n.label)
        note(`renamed ${JSON.stringify(old.label)} to ${JSON.stringify(n.label)}`)
      }
      const colour = lookOf(n).color
      if (colour && colour !== lookOf(old).color) {
        xml = setFill(xml, id, colour)
        note(`recoloured ${JSON.stringify(n.label)}`)
      }
      if (n.type !== old.type) warnings.push(`${where}: ${JSON.stringify(n.label)} changed from ${old.type} to ${n.type}; its shape in Visio was left as it was.`)
      const gone = (old.notes ?? '').split('\n').filter((t) => t && !newNotes.has(t))
      const fresh = (n.notes ?? '').split('\n').filter((t) => t && !oldNotes.has(t))
      for (let k = 0; k < Math.max(gone.length, fresh.length); k++) {
        const s = gone[k] ? page.shapes.find((x) => collapse(x.text).includes(collapse(gone[k]!))) : undefined
        if (s && fresh[k]) {
          xml = setText(xml, s.id, collapse(s.text).replace(collapse(gone[k]!), () => fresh[k]!))
          note(`note is now ${JSON.stringify(fresh[k])}`)
        } else warnings.push(`${where}: a note on ${JSON.stringify(n.label)} was added or removed; change the note box in Visio by hand.`)
      }
    }

    const pair = (e: { source: string; target: string }) => `${e.source}>${e.target}`
    const wasLinks = new Map(was.edges.map((e) => [pair(e), e]))
    const nowLinks = new Map(file.edges.map((e) => [pair(e), e]))
    const label = (s: string) => JSON.stringify(nowNodes.get(s)?.label ?? wasNodes.get(s)?.label ?? s)
    for (const [k, e] of wasLinks) {
      if (nowLinks.has(k) || !nowNodes.has(e.source) || !nowNodes.has(e.target)) continue
      const line = lineOf(e)
      // one drawn line can stand for several links; it goes only when none of them is left
      if (!line || file.edges.some((x) => lineOf(x) === line)) warnings.push(`${where}: the link ${label(e.source)} → ${label(e.target)} shares its line with another, so the drawing was not changed.`)
      else {
        xml = removeShape(xml, line)
        note(`removed the link ${label(e.source)} → ${label(e.target)}`)
      }
    }
    for (const [k, e] of nowLinks) {
      const old = wasLinks.get(k)
      if (old) {
        if ((e.label ?? '') !== (old.label ?? '')) {
          const line = lineOf(old)
          if (line) {
            xml = setText(xml, line, e.label ?? '')
            note(`link ${label(e.source)} → ${label(e.target)} now reads ${JSON.stringify(e.label ?? '')}`)
          }
        }
        continue
      }
      const from = sheetOfStep.get(e.source)
      const to = sheetOfStep.get(e.target)
      const a = from ? byId.get(from) : undefined
      const b = to ? byId.get(to) : undefined
      if (!a || !b) {
        warnings.push(`${where}: could not draw the link ${label(e.source)} → ${label(e.target)}.`)
        continue
      }
      const id = ++top
      xml = addShape(xml, plainConnector(id, a, b, e.label ?? ''))
      xml = addConnects(xml, `<Connect FromSheet="${id}" FromCell="BeginX" FromPart="9" ToSheet="${from}" ToCell="PinX" ToPart="3"/><Connect FromSheet="${id}" FromCell="EndX" FromPart="12" ToSheet="${to}" ToCell="PinX" ToPart="3"/>`)
      note(`added the link ${label(e.source)} → ${label(e.target)}`)
    }
    if (xml !== start) changed.set(page.path, xml)
  })

  return { bytes: changed.size ? repack(parts, changed) : original, changes, warnings }
}
