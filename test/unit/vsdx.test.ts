import { test } from 'node:test'
import assert from 'node:assert/strict'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import sample from '../../src/sample.raci.json'
import { tidy, type ProcessFile } from '../../src/model'
import { fromRaciCsv } from '../../src/codecs/csv'
import { fromVsdx, toVsdx, toVsdxSet, vsdxPages } from '../../src/codecs/vsdx'
import { kid, kids, parseXml, type XNode } from '../../src/codecs/xml'
import type { ExportNote } from '../../src/changelog'
import { BUILTIN_LEGEND } from '../../src/legend'

const base = (): ProcessFile => tidy(JSON.parse(JSON.stringify(sample)) as ProcessFile)

// ---- the XML reader ----

test('the XML reader handles entities, CDATA, comments, mixed text and attributes', () => {
  const doc = parseXml(`<?xml version="1.0"?><!-- c --><a:Root xmlns:a="u" ID="1"><Text>One &amp; <cp IX="0"/>two<fld>3</fld>&#x41;<![CDATA[<b>]]></Text><E v='x"y' w="&lt;"/></a:Root>`)
  const root = doc.children[0]
  assert.equal(root.name, 'Root')
  assert.equal(root.attrs.ID, '1')
  assert.equal(kid(root, 'Text')!.text, 'One & two3A<b>')
  assert.equal(kid(root, 'E')!.attrs.v, 'x"y')
  assert.equal(kid(root, 'E')!.attrs.w, '<')
})

// ---- Visio's table (Process Step ID, Next Step ID, Connector Label, Shape Type, Function) ----

test('a Visio flowchart table links steps by Next Step ID and puts Function in lanes', () => {
  const table = [
    'Process Step ID,Process Step Description,Next Step ID,Connector Label,Shape Type,Function,Phase',
    '1,Order placed,2,,Start/End,Customer,Intake',
    '2,Receive order,3,,Process,Sales,Intake',
    '3,In stock?,"4,5","Yes,No",Decision,Warehouse,Fulfil',
    '4,Ship it,6,,Process,Warehouse,Fulfil',
    '5,Back-order,2,,Process,Warehouse,Fulfil',
    '6,Done,,,Start/End,Customer,Close',
  ].join('\n')
  const { file, warnings } = fromRaciCsv(table, 'Orders')
  const label = (id: string) => file.nodes.find((n) => n.id === id)!.label
  assert.deepEqual(file.nodes.map((n) => [n.label, n.type, n.lane]), [
    ['Order placed', 'start', 'customer'],
    ['Receive order', 'task', 'sales'],
    ['In stock?', 'decision', 'warehouse'],
    ['Ship it', 'task', 'warehouse'],
    ['Back-order', 'task', 'warehouse'],
    ['Done', 'end', 'customer'],
  ])
  assert.deepEqual(file.lanes!.map((l) => l.name), ['Customer', 'Sales', 'Warehouse'])
  assert.deepEqual(file.edges.map((e) => [label(e.source), label(e.target), e.label ?? '']), [
    ['Order placed', 'Receive order', ''],
    ['Receive order', 'In stock?', ''],
    ['In stock?', 'Ship it', 'Yes'],
    ['In stock?', 'Back-order', 'No'],
    ['Ship it', 'Done', ''],
    ['Back-order', 'Receive order', ''],
  ])
  assert.deepEqual(file.nodes[1].metadata, { Phase: 'Intake' })
  assert.ok(warnings.some((w) => /linked by the next-step column/.test(w)))
  assert.ok(!warnings.some((w) => /row order/.test(w)))
})

test('a next step that is not in the table is reported, and an empty column falls back to row order', () => {
  const a = fromRaciCsv('Process Step ID,Process Step Description,Next Step ID\n1,One,2\n2,Two,9', 'x')
  assert.equal(a.file.edges.length, 1)
  assert.ok(a.warnings.some((w) => /Row 3: the next step “9” is not in the table/.test(w)))
  const b = fromRaciCsv('Step,Next Step ID\nOne,\nTwo,\nThree,', 'x')
  assert.equal(b.file.edges.length, 2)
  assert.ok(b.warnings.some((w) => /row order/.test(w)))
})

// ---- a Visio drawing ----

const NS = 'xmlns="http://schemas.microsoft.com/office/visio/2012/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
const RELS = 'xmlns="http://schemas.openxmlformats.org/package/2006/relationships"'
const pkg = (page: string, masters = '', extra: Record<string, string> = {}) =>
  zipSync(Object.fromEntries(Object.entries({
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    'visio/document.xml': `<VisioDocument ${NS}/>`,
    'visio/_rels/document.xml.rels': `<Relationships ${RELS}><Relationship Id="rId1" Type="http://schemas.microsoft.com/visio/2010/relationships/pages" Target="pages/pages.xml"/></Relationships>`,
    'visio/pages/pages.xml': `<Pages ${NS}><Page ID="0" Name="Flow" NameU="Flow"><Rel r:id="rId1"/></Page></Pages>`,
    'visio/pages/_rels/pages.xml.rels': `<Relationships ${RELS}><Relationship Id="rId1" Type="http://schemas.microsoft.com/visio/2010/relationships/page" Target="page1.xml"/></Relationships>`,
    'visio/pages/page1.xml': page,
    ...(masters ? { 'visio/masters/masters.xml': masters } : {}),
    ...extra,
  }).map(([k, v]) => [k, strToU8(v)])))

const cells = (o: Record<string, number | string>) => Object.entries(o).map(([n, v]) => `<Cell N="${n}" V="${v}"/>`).join('')
const box = (id: number, master: number, x: number, y: number, text: string, extra = '', w = 1.4, h = 0.6) =>
  `<Shape ID="${id}" Type="Shape" Master="${master}">${cells({ PinX: x, PinY: y, Width: w, Height: h })}${extra}<Text>${text}</Text></Shape>`
const data = (rows: [string, string][]) => `<Section N="Property">${rows.map(([l, v]) => `<Row N="${l.replace(/\W/g, '')}"><Cell N="Value" V="${v}"/><Cell N="Label" V="${l}"/></Row>`).join('')}</Section>`
const line = (id: number, from: number, to: number, text = '', extra: Record<string, number> = {}) =>
  `<Shape ID="${id}" Type="Shape" Master="3">${cells({ PinX: 5, PinY: 5, Width: 1, Height: 0, BeginX: 4, BeginY: 5, EndX: 6, EndY: 5, ...extra })}${text ? `<Text>${text}</Text>` : ''}</Shape>`

test('a cross-functional flowchart from Visio: lanes from the swimlane shapes, steps by master name, links from the connectors', () => {
  const masters = `<Masters ${NS}>${['Process', 'Decision', 'Dynamic connector', 'Swimlane', 'Start/End', 'Separator', 'Cross-functional Flowchart'].map((n, i) => `<Master ID="${i + 1}" NameU="${n}"/>`).join('')}</Masters>`
  // the container is a group at the page origin, so its lanes are placed in page coordinates
  const container = `<Shape ID="1" Type="Group" Master="7">${cells({ PinX: 5, PinY: 3, Width: 10, Height: 6 })}<Shapes>${box(2, 4, 5, 4.5, 'Finance', '', 10, 3)}${box(3, 4, 5, 1.5, 'Counsel', '', 10, 3)}${box(4, 6, 5, 3, '', '', 10, 0.1)}</Shapes></Shape>`
  const page = `<PageContents ${NS}><Shapes>${container}
    ${box(10, 5, 1.5, 4.5, 'Invoice received')}
    ${box(11, 1, 4, 4.5, 'Check invoice', data([['Owner', 'AP Clerk'], ['Accountable', 'Manager'], ['Duration', '2 days'], ['Description', 'Match it to the PO'], ['Cost', '12']]))}
    ${box(12, 2, 6.5, 4.5, 'Approved?')}
    ${box(13, 1, 6.5, 1.5, 'Review terms', data([['Responsible', 'Counsel, Paralegal']]))}
    ${box(14, 5, 9, 4.5, 'Done')}
    ${line(20, 10, 11)}${line(21, 11, 12)}${line(22, 12, 14, 'Yes')}${line(23, 12, 13, 'Needs review')}${line(24, 12, 13, '', { BeginArrow: 13, EndArrow: 0 })}${line(25, 0, 0, '', { BeginX: 20, EndX: 22 })}
  </Shapes><Connects>
    <Connect FromSheet="20" FromCell="BeginX" FromPart="9" ToSheet="10" ToCell="PinX" ToPart="3"/><Connect FromSheet="20" FromCell="EndX" FromPart="12" ToSheet="11" ToCell="PinX" ToPart="3"/>
    <Connect FromSheet="21" FromCell="BeginX" FromPart="9" ToSheet="11" ToCell="PinX" ToPart="3"/><Connect FromSheet="21" FromCell="EndX" FromPart="12" ToSheet="12" ToCell="PinX" ToPart="3"/>
    <Connect FromSheet="22" FromCell="BeginX" FromPart="9" ToSheet="12" ToCell="PinX" ToPart="3"/><Connect FromSheet="22" FromCell="EndX" FromPart="12" ToSheet="14" ToCell="PinX" ToPart="3"/>
    <Connect FromSheet="23" FromCell="BeginX" FromPart="9" ToSheet="12" ToCell="PinX" ToPart="3"/><Connect FromSheet="23" FromCell="EndX" FromPart="12" ToSheet="13" ToCell="PinX" ToPart="3"/>
    <Connect FromSheet="24" FromCell="BeginX" FromPart="9" ToSheet="12" ToCell="PinX" ToPart="3"/><Connect FromSheet="24" FromCell="EndX" FromPart="12" ToSheet="13" ToCell="PinX" ToPart="3"/>
  </Connects></PageContents>`
  const { file, warnings } = fromVsdx(pkg(page, masters), 'Invoices')
  assert.equal(file.name, 'Invoices')
  assert.deepEqual(file.lanes!.map((l) => l.name), ['Finance', 'Counsel'])
  assert.deepEqual(file.nodes.map((n) => [n.label, n.type, n.lane]), [
    ['Invoice received', 'start', 'finance'],
    ['Check invoice', 'task', 'finance'],
    ['Approved?', 'decision', 'finance'],
    ['Done', 'end', 'finance'],
    ['Review terms', 'task', 'counsel'],
  ])
  const name = (id: string) => file.nodes.find((n) => n.id === id)!.label
  assert.deepEqual(file.edges.map((e) => [name(e.source), name(e.target), e.label ?? '']), [
    ['Invoice received', 'Check invoice', ''],
    ['Check invoice', 'Approved?', ''],
    ['Approved?', 'Done', 'Yes'],
    ['Approved?', 'Review terms', 'Needs review'],
    ['Review terms', 'Approved?', ''], // the arrow head was on the first end
  ])
  const check = file.nodes.find((n) => n.label === 'Check invoice')!
  const names = (ids: string[] | undefined) => (ids ?? []).map((id) => file.roles.find((r) => r.id === id)!.name)
  assert.deepEqual(names(check.raci?.R), ['AP Clerk'])
  assert.deepEqual(names(check.raci?.A), ['Manager'])
  assert.deepEqual(names(file.nodes.find((n) => n.label === 'Review terms')!.raci?.R), ['Counsel', 'Paralegal'])
  assert.equal(check.sla, '2 days')
  assert.equal(check.description, 'Match it to the PO')
  assert.deepEqual(check.metadata, { Cost: '12' })
  assert.ok(warnings.some((w) => /not attached to a step at both ends/.test(w)))
  assert.ok(warnings.some((w) => /laid out again/.test(w)))
})

test('shapes with no masters are told apart by their outline, and lanes that run left to right are read too', () => {
  const diamond = (id: number, x: number, y: number, text: string) =>
    `<Shape ID="${id}" Type="Shape" NameU="Sheet.${id}">${cells({ PinX: x, PinY: y, Width: 2, Height: 1 })}<Section N="Geometry" IX="0"><Row T="MoveTo" IX="1"><Cell N="X" V="1"/><Cell N="Y" V="0"/></Row><Row T="LineTo" IX="2"><Cell N="X" V="2"/><Cell N="Y" V="0.5"/></Row><Row T="LineTo" IX="3"><Cell N="X" V="1"/><Cell N="Y" V="1"/></Row><Row T="LineTo" IX="4"><Cell N="X" V="0"/><Cell N="Y" V="0.5"/></Row><Row T="LineTo" IX="5"><Cell N="X" V="1"/><Cell N="Y" V="0"/></Row></Section><Text>${text}</Text></Shape>`
  const lane = (id: number, x: number, text: string) => `<Shape ID="${id}" Type="Shape" NameU="Swimlane">${cells({ PinX: x, PinY: 4, Width: 3, Height: 8 })}<Text>${text}</Text></Shape>`
  const plain = (id: number, x: number, y: number, text: string) => `<Shape ID="${id}" Type="Shape" NameU="Sheet.${id}">${cells({ PinX: x, PinY: y, Width: 1.5, Height: 0.7 })}<Text>${text}</Text></Shape>`
  const page = `<PageContents ${NS}><Shapes>${lane(1, 1.5, 'Customer')}${lane(2, 4.5, 'Shop')}${plain(10, 1.5, 6, 'Order')}${diamond(11, 4.5, 4, 'In stock?')}</Shapes><Connects><Connect FromSheet="30" FromCell="BeginX" ToSheet="10"/><Connect FromSheet="30" FromCell="EndX" ToSheet="11"/></Connects></PageContents>`
  const { file, warnings } = fromVsdx(pkg(page.replace('</Shapes>', `<Shape ID="30" Type="Shape" NameU="Sheet.30">${cells({ BeginX: 1, BeginY: 1, EndX: 2, EndY: 2, PinX: 1, PinY: 1, Width: 1, Height: 1 })}</Shape></Shapes>`)), '', 'Shop')
  assert.deepEqual(file.lanes!.map((l) => l.name), ['Customer', 'Shop'])
  assert.deepEqual(file.nodes.map((n) => [n.label, n.type, n.lane]), [['Order', 'task', 'customer'], ['In stock?', 'decision', 'shop']])
  assert.equal(file.edges.length, 1)
  assert.ok(warnings.some((w) => /left to right/.test(w)))
})

test('things that are not a readable drawing are refused with a reason', () => {
  assert.throws(() => fromVsdx(new Uint8Array([1, 2, 3, 4])), /not a Visio drawing/)
  assert.throws(() => fromVsdx(zipSync({ 'hello.txt': strToU8('hi') })), /no visio\/document\.xml/)
  assert.throws(() => fromVsdx(pkg(`<PageContents ${NS}><Shapes/></PageContents>`)), /No steps were found/)
})

// ---- writing a drawing ----

test('a drawing that would unpack to far more XML than any drawing holds is refused, not opened', () => {
  const big = zipSync({ 'visio/document.xml': strToU8('<VisioDocument/>'), 'visio/pages/page1.xml': new Uint8Array(101_000_000) }, { level: 1 })
  assert.ok(big.length < 1_000_000, 'zeros pack down to almost nothing')
  assert.throws(() => fromVsdx(big, 'Big'), /too big to read/)
})

test('the drawing holds the parts Visio expects, and every part is well-formed XML', () => {
  const { bytes, warnings } = toVsdx(base())
  const parts = unzipSync(bytes)
  assert.deepEqual(Object.keys(parts).sort(), [
    '[Content_Types].xml',
    '_rels/.rels',
    'visio/_rels/document.xml.rels',
    'visio/document.xml',
    'visio/masters/_rels/masters.xml.rels',
    'visio/masters/master1.xml',
    'visio/masters/masters.xml',
    'visio/pages/_rels/page1.xml.rels',
    'visio/pages/_rels/pages.xml.rels',
    'visio/pages/page1.xml',
    'visio/pages/pages.xml',
  ])
  const roots: Record<string, string> = { '[Content_Types].xml': 'Types', '_rels/.rels': 'Relationships', 'visio/document.xml': 'VisioDocument', 'visio/masters/masters.xml': 'Masters', 'visio/masters/master1.xml': 'MasterContents', 'visio/pages/pages.xml': 'Pages', 'visio/pages/page1.xml': 'PageContents' }
  for (const [name, root] of Object.entries(roots)) assert.equal(parseXml(new TextDecoder().decode(parts[name])).children[0].name, root, name)
  assert.ok(warnings.length > 0)
  const page = parseXml(new TextDecoder().decode(parts['visio/pages/page1.xml'])).children[0]
  const ids = kid(page, 'Shapes')!.children.map((s) => s.attrs.ID)
  assert.equal(new Set(ids).size, ids.length, 'shape ids are unique')
  const f = base()
  assert.equal(ids.length, (f.lanes?.length ?? 0) + f.edges.length + f.nodes.length)
  assert.equal(kid(page, 'Connects')!.children.length, f.edges.length * 2)
})

test('the package hangs together: every relationship leads to a part, every part has a type, and connectors name real steps', () => {
  const parts = unzipSync(toVsdx(base()).bytes)
  const text = (name: string) => new TextDecoder().decode(parts[name])
  // every relationship target exists, resolved against the folder of the part that owns the relationships
  for (const name of Object.keys(parts).filter((n) => n.endsWith('.rels'))) {
    // the package's own relationships (_rels/.rels) resolve from the top; the others from the folder of the part they belong to
    const owner = name === '_rels/.rels' ? '' : name.replace(/_rels\/([^/]+)\.rels$/, '$1')
    const folder = owner.includes('/') ? owner.slice(0, owner.lastIndexOf('/') + 1) : ''
    for (const rel of kids(parseXml(text(name)).children[0], 'Relationship')) {
      const parts2 = (folder + rel.attrs.Target).split('/')
      const resolved: string[] = []
      for (const seg of parts2) seg === '..' ? resolved.pop() : resolved.push(seg)
      assert.ok(resolved.join('/') in parts, `${name}: ${rel.attrs.Target} leads to a part`)
    }
  }
  // every part except the type list and the relationship files is declared there
  const declared = kids(parseXml(text('[Content_Types].xml')).children[0], 'Override').map((o) => o.attrs.PartName.slice(1))
  for (const name of Object.keys(parts).filter((n) => !n.endsWith('.rels') && n !== '[Content_Types].xml')) assert.ok(declared.includes(name), `${name} has a content type`)
  for (const d of declared) assert.ok(d in parts, `${d} exists`)
  // each connector is an instance of the master the page lists, and is glued through steps that exist
  const page = parseXml(text('visio/pages/page1.xml')).children[0]
  const shapes = kid(page, 'Shapes')!.children
  const names = new Set(shapes.map((s) => s.attrs.NameU))
  const masterIds = kids(parseXml(text('visio/masters/masters.xml')).children[0], 'Master').map((m) => m.attrs.ID)
  const wires = shapes.filter((s) => s.attrs.Master)
  assert.equal(wires.length, base().edges.length)
  for (const w of wires) {
    assert.ok(masterIds.includes(w.attrs.Master!), 'its master is defined')
    for (const c of kids(w, 'Cell').filter((c) => /^(Beg|End)Trigger$/.test(c.attrs.N ?? ''))) {
      const target = /^_XFTRIGGER\((.+)!EventXFMod\)$/.exec(c.attrs.F ?? '')?.[1]
      assert.ok(target && names.has(target), `${c.attrs.N} watches a shape that exists (${target})`)
    }
  }
})

test('a process written as a drawing and read back keeps its steps, links, lanes and who is involved', () => {
  const f = base()
  const back = fromVsdx(toVsdx(f).bytes, 'Back').file
  const label = (p: ProcessFile, id: string) => p.nodes.find((n) => n.id === id)!.label
  const laneName = (p: ProcessFile, id?: string) => p.lanes?.find((l) => l.id === id)?.name
  const roles = (p: ProcessFile, ids: string[] | undefined) => (ids ?? []).map((r) => p.roles.find((x) => x.id === r)!.name).sort()
  assert.deepEqual(back.lanes!.map((l) => l.name), f.lanes!.map((l) => l.name))
  assert.equal(back.nodes.length, f.nodes.length)
  for (const n of f.nodes) {
    const m = back.nodes.find((x) => x.id === n.id)!
    assert.ok(m, `step ${n.id} is still there under its own id`)
    assert.equal(m.label, n.label)
    assert.equal(m.type, n.type)
    assert.equal(laneName(back, m.lane), laneName(f, n.lane), `${n.label}: lane`)
    for (const l of ['R', 'A', 'C', 'I'] as const) assert.deepEqual(roles(back, m.raci?.[l]), roles(f, n.raci?.[l]), `${n.label}: ${l}`)
    assert.equal(m.description, n.description)
    assert.equal(m.sla, n.sla)
    assert.equal(m.notes, n.notes)
  }
  const edge = (p: ProcessFile) => p.edges.map((e) => `${label(p, e.source)} > ${label(p, e.target)} ${e.label ?? e.condition ?? ''}`.trim()).sort()
  assert.deepEqual(edge(back), edge(f).map((s) => s))
})

test('a legend and a title above the diagram do not slide the steps off their lanes', () => {
  const plain = base()
  const dressed: ProcessFile = { ...plain, title: 'Invoice approval, as drawn', legend: structuredClone(BUILTIN_LEGEND) }
  const laneName = (p: ProcessFile, id?: string) => p.lanes?.find((l) => l.id === id)?.name
  for (const f of [plain, dressed]) {
    const back = fromVsdx(toVsdx(f).bytes, 'Back').file
    assert.deepEqual(back.lanes!.map((l) => l.name), f.lanes!.map((l) => l.name))
    for (const n of f.nodes) assert.equal(laneName(back, back.nodes.find((x) => x.id === n.id)?.lane), laneName(f, n.lane), `${n.label}: lane`)
  }
})

test('awkward text survives a trip through a drawing', () => {
  let f = base()
  f = { ...f, nodes: f.nodes.map((n, i) => (i === 1 ? { ...n, label: 'Pay "A&B" <now> ’x’', notes: 'Line one\nLine <two> & \u0001 more' } : n)) }
  const back = fromVsdx(toVsdx(f).bytes, 'x').file
  const m = back.nodes.find((n) => n.id === f.nodes[1].id)!
  assert.equal(m.label, 'Pay "A&B" <now> ’x’')
  assert.equal(m.notes, 'Line one Line <two> & more')
})

// ---- comments, documents, sub-processes and hyperlinks ----

const partText = (bytes: Uint8Array, name: string) => new TextDecoder().decode(unzipSync(bytes)[name])
const pageOf = (bytes: Uint8Array) => parseXml(partText(bytes, 'visio/pages/page1.xml')).children[0]
const shapesOf = (page: XNode) => kid(page, 'Shapes')!.children
/** A shape's Shape Data as label -> value */
const dataOf = (shape: XNode) => {
  const out: Record<string, string> = {}
  for (const sec of kids(shape, 'Section')) {
    if (sec.attrs.N !== 'Property') continue
    for (const row of kids(sec, 'Row')) {
      const c = Object.fromEntries(kids(row, 'Cell').map((x) => [x.attrs.N, x.attrs.V]))
      out[c.Label] = c.Value
    }
  }
  return out
}
const stepShape = (page: XNode, stepId: string) => shapesOf(page).find((x) => dataOf(x)['Step ID'] === stepId)!
const roleNames = (p: ProcessFile, ids: string[] | undefined) => (ids ?? []).map((r) => p.roles.find((x) => x.id === r)!.name).sort()

const NOTES: ExportNote[] = [
  { target: { kind: 'page' }, version: 'v1', at: '2026-12-10T09:00:00.000Z', about: 'published', text: 'First version' },
  { target: { kind: 'step', id: 'check' }, version: 'v2', at: '2026-12-11T09:30:15.000Z', subject: 'Check invoice', about: 'name changed (Check → Check invoice)', text: 'Matches the audit wording' },
  { target: { kind: 'link', id: 'e2' }, version: 'v2', at: '2026-12-11T09:30:15.000Z', subject: 'Check invoice → Review terms', about: 'link added', text: 'Only above 10 000' },
  { target: { kind: 'lane', id: 'legal' }, version: 'v2', at: '2026-12-11T09:30:15.000Z', subject: 'Counsel', about: 'lane added', text: 'Legal joined the process' },
  { target: { kind: 'page' }, version: 'v2', at: '2026-12-11T09:30:15.000Z', subject: 'Post payment', about: 'task removed', text: 'Paid in the ERP now' },
  { target: { kind: 'step', id: 'gone' }, version: 'v2', at: '2026-12-11T09:30:15.000Z', subject: 'Old step', about: 'task removed', text: 'A step that is not in the drawing' },
  { target: { kind: 'step', id: 'terms' }, version: 'v3 · WIP', subject: 'Review terms', about: 'time limit changed (empty → 1 day)', text: 'To be confirmed & <agreed>' },
]

test('notes from the change log become comments on the shapes they are about, set up the way the Visio file format describes', () => {
  const { bytes, warnings } = toVsdx(base(), { notes: NOTES, now: '2026-12-15T12:00:00.000Z' })
  const parts = unzipSync(bytes)
  assert.ok('visio/comments.xml' in parts)
  // declared with the content type, and reached from the document part by the relationship type, as [MS-VSDX] says
  const type = kids(parseXml(partText(bytes, '[Content_Types].xml')).children[0], 'Override').find((o) => o.attrs.PartName === '/visio/comments.xml')
  assert.equal(type?.attrs.ContentType, 'application/vnd.ms-visio.comments+xml')
  const rel = kids(parseXml(partText(bytes, 'visio/_rels/document.xml.rels')).children[0], 'Relationship').find((r) => r.attrs.Type === 'http://schemas.microsoft.com/visio/2010/relationships/comments')
  assert.equal(rel?.attrs.Target, 'comments.xml')
  assert.equal(new Set(kids(parseXml(partText(bytes, 'visio/_rels/document.xml.rels')).children[0], 'Relationship').map((r) => r.attrs.Id)).size, 3, 'relationship ids are unique')

  const root = parseXml(partText(bytes, 'visio/comments.xml')).children[0]
  assert.equal(root.name, 'Comments')
  const authors = kids(kid(root, 'AuthorList'), 'AuthorEntry')
  assert.deepEqual(authors.map((a) => [a.attrs.ID, a.attrs.Name, a.attrs.Initials]), [['1', 'Change log', 'CL']])
  const comments = kids(kid(root, 'CommentList'), 'CommentEntry')
  assert.equal(comments.length, NOTES.length)

  const pageId = kid(parseXml(partText(bytes, 'visio/pages/pages.xml')).children[0], 'Page')!.attrs.ID
  const page = pageOf(bytes)
  const shapeIds = new Set(shapesOf(page).map((x) => x.attrs.ID))
  assert.deepEqual(comments.map((c) => c.attrs.CommentID), NOTES.map((_, i) => String(i + 1)), 'comment ids run from 1 and are not repeated')
  for (const c of comments) {
    assert.ok(authors.some((a) => a.attrs.ID === c.attrs.AuthorID), 'the author exists')
    assert.equal(c.attrs.PageID, pageId, 'the comment is on the page that is in the drawing')
    assert.ok(c.attrs.ShapeID === undefined || shapeIds.has(c.attrs.ShapeID), 'a comment on a shape names a shape that is there')
    assert.match(c.attrs.Date, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/, 'a date without a zone, to the second, as Visio writes them')
    assert.ok(c.attrs.EditDate >= c.attrs.Date)
    assert.equal(c.attrs.Done, '0')
  }
  assert.equal(comments[0].attrs.Date, '2026-12-10T09:00:00', 'a version is dated when it was published')
  assert.equal(comments[6].attrs.Date, '2026-12-15T12:00:00', 'work in progress is dated when the drawing was made')

  // where each one is
  const on = (i: number) => comments[i].attrs.ShapeID
  assert.equal(on(0), undefined, 'a version note is on the page')
  assert.equal(on(1), stepShape(page, 'check').attrs.ID, 'a step note is on the step')
  assert.equal(on(6), stepShape(page, 'terms').attrs.ID)
  const lane = shapesOf(page).find((x) => /^Swimlane/.test(x.attrs.NameU ?? '') && kid(x, 'Text')?.text === 'Counsel')!
  assert.equal(on(3), lane.attrs.ID, 'a lane note is on the lane')
  // a link note is on the connector that is glued from Check invoice to Review terms
  const glued = kids(kid(page, 'Connects'), 'Connect').filter((c) => c.attrs.FromSheet === on(2))
  assert.equal(glued.find((c) => c.attrs.FromCell === 'BeginX')?.attrs.ToSheet, stepShape(page, 'check').attrs.ID)
  assert.equal(glued.find((c) => c.attrs.FromCell === 'EndX')?.attrs.ToSheet, stepShape(page, 'terms').attrs.ID)
  assert.equal(on(4), undefined, 'a note about something that was removed is on the page')
  assert.equal(on(5), undefined, 'so is one about a step that is not in the drawing')

  // what they say: the version and what changed, then the note itself
  const say = (i: number) => comments[i].text
  assert.match(say(0), /^v1 · published\s+First version$/)
  assert.match(say(1), /^v2 · name changed \(Check → Check invoice\)\s+Matches the audit wording$/)
  assert.match(say(4), /^v2 · Post payment: task removed\s+Paid in the ERP now$/, 'on the page, a note says what it is about')
  assert.match(say(6), /^v3 · WIP · time limit changed \(empty → 1 day\)\s+To be confirmed & <agreed>$/, 'markup in a note is text, not markup')
  assert.ok(say(1).includes('\n'), 'the line about the change and the note are on separate lines')

  // the notes about a step are also in its Shape Data, for programs that do not show comments
  assert.equal(dataOf(stepShape(page, 'check'))['Change notes'], 'v2: Matches the audit wording')
  assert.equal(dataOf(stepShape(page, 'terms'))['Change notes'], 'v3 · WIP: To be confirmed & <agreed>')
  assert.equal(dataOf(stepShape(page, 'post'))['Change notes'], undefined)
  assert.ok(warnings.some((w) => new RegExp(`${NOTES.length} change-log notes are in the drawing as comments`).test(w)))
})

test('without notes there is no comments part, and a drawing with comments still reads back as the same process', () => {
  for (const opts of [undefined, { notes: [] }]) {
    const parts = unzipSync(toVsdx(base(), opts).bytes)
    assert.ok(!('visio/comments.xml' in parts))
    assert.ok(!partText(toVsdx(base(), opts).bytes, '[Content_Types].xml').includes('comments'))
    assert.ok(!partText(toVsdx(base(), opts).bytes, 'visio/_rels/document.xml.rels').includes('comments'))
  }
  const f = base()
  const back = fromVsdx(toVsdx(f, { notes: NOTES }).bytes, 'Back').file
  const byId = (p: ProcessFile) => p.nodes.map((n) => [n.id, n.label, n.type]).sort((a, b) => a[0].localeCompare(b[0]))
  assert.deepEqual(byId(back), byId(f), 'the steps come back by their own ids (the order follows the lanes)')
  assert.equal(back.edges.length, f.edges.length)
  assert.ok(back.nodes.every((n) => !n.metadata), 'the notes kept in Shape Data for other programs are not brought back as extra fields')
  assert.equal(JSON.stringify(toVsdx(f, { notes: NOTES, now: '2026-12-15T12:00:00.000Z' }).bytes), JSON.stringify(toVsdx(f, { notes: NOTES, now: '2026-12-15T12:00:00.000Z' }).bytes), 'the same input gives the same file')
})

test('a document and a sub-process are drawn as Visio shapes, with their files as hyperlinks, and come back as what they were', () => {
  const f: ProcessFile = {
    ...base(),
    nodes: base().nodes.map((n) =>
      n.id === 'terms'
        ? {
            ...n,
            type: 'document',
            attachments: [
              { id: 'a1', title: 'Terms template', url: 'https://example.sharepoint.com/sites/legal/terms.docx' },
              { id: 'a2', title: 'Signed copies', url: '\\\\fileserver\\legal\\signed' },
            ],
            access: { editors: ['counsel'], readers: ['mgr', 'clerk'] },
          }
        : n.id === 'post'
          ? { ...n, type: 'process', subprocess: { process: 'payments', step: 'start', path: 'payments.raci.json' }, handoffs: [{ id: 'h1', process: 'payments', step: 'start', label: 'to payments' }] }
          : n,
    ),
  }
  const { bytes } = toVsdx(f)
  const page = pageOf(bytes)
  const doc = stepShape(page, 'terms')
  const sub = stepShape(page, 'post')
  assert.match(doc.attrs.NameU, /^Document\.\d+$/)
  assert.match(sub.attrs.NameU, /^Subprocess\.\d+$/)

  // the files are hyperlinks: one row each, in Visio's own cells, and none is the default (a double click keeps editing the text)
  const section = kids(doc, 'Section').find((x) => x.attrs.N === 'Hyperlink')!
  const rows = kids(section, 'Row').map((r) => Object.fromEntries(kids(r, 'Cell').map((c) => [c.attrs.N, c.attrs.V])))
  assert.deepEqual(rows.map((r) => [r.Description, r.Address]), [['Terms template', 'https://example.sharepoint.com/sites/legal/terms.docx'], ['Signed copies', '\\\\fileserver\\legal\\signed']])
  assert.ok(rows.every((r) => r.Default === '0' && r.NewWindow === '0' && r.Invisible === '0' && 'SubAddress' in r && 'ExtraInfo' in r && 'Frame' in r && 'SortKey' in r))
  assert.deepEqual(kids(section, 'Row').map((r) => r.attrs.N), ['Row_1', 'Row_2'])
  assert.ok(!kids(stepShape(page, 'check'), 'Section').some((x) => x.attrs.N === 'Hyperlink'), 'a step with no files has no hyperlink section')

  // and what a person reading the drawing sees as Shape Data
  const d = dataOf(doc)
  assert.equal(d['Kept in'], 'SharePoint, Network share')
  assert.equal(d['Can edit'], 'Counsel')
  assert.deepEqual(d['Can read'].split(', ').sort(), ['AP Clerk', 'Manager'])
  const e = dataOf(sub)
  assert.deepEqual([e.Process, e['Process step'], e['Process file'], e['Hands off to']], ['payments', 'start', 'payments.raci.json', 'to payments: payments / start'])

  // the outlines are fractions of the box: a wavy bottom for the document, a bar down each side for the sub-process
  const outline = (x: XNode) => kids(kids(x, 'Section').find((s) => s.attrs.N === 'Geometry'), 'Row').map((r) => [Number(kids(r, 'Cell')[0].attrs.V), Number(kids(r, 'Cell')[1].attrs.V)])
  const wavy = outline(doc)
  assert.ok(wavy.length > 12, 'a wave takes a good many points')
  assert.ok(wavy.every(([x, y]) => x >= 0 && x <= 1 && y >= 0 && y <= 1), 'and every one is inside the box')
  assert.deepEqual([wavy[0], wavy[wavy.length - 1]], [wavy[0], wavy[0]], 'the outline is closed')
  assert.ok(new Set(wavy.filter(([x]) => x > 0 && x < 1).map(([, y]) => y)).size > 3, 'the bottom edge is not straight')
  // the box is one geometry section and each bar is another, as in Visio's own Subprocess shape
  const parts = kids(sub, 'Section').filter((s) => s.attrs.N === 'Geometry').map((g) => kids(g, 'Row').map((r) => [Number(kids(r, 'Cell')[0].attrs.V), Number(kids(r, 'Cell')[1].attrs.V)]))
  const box = parts[0]
  assert.deepEqual([box[0], box[box.length - 1]], [box[0], box[0]], 'the outline is closed')
  assert.equal(parts.length, 3, 'the box and two bars')
  assert.equal(new Set(parts.flat().map(([x]) => x)).size, 4, 'two bars, so four distinct x positions: both sides and both bars')

  // read back
  const back = fromVsdx(bytes, 'Back').file
  const t = back.nodes.find((n) => n.id === 'terms')!
  const p = back.nodes.find((n) => n.id === 'post')!
  assert.equal(t.type, 'document')
  assert.equal(p.type, 'process')
  assert.deepEqual(t.attachments!.map((a) => [a.title, a.url]), [['Terms template', 'https://example.sharepoint.com/sites/legal/terms.docx'], ['Signed copies', '\\\\fileserver\\legal\\signed']])
  assert.deepEqual(roleNames(back, t.access?.editors), ['Counsel'])
  assert.deepEqual(roleNames(back, t.access?.readers), ['AP Clerk', 'Manager'])
  assert.deepEqual(p.subprocess, { process: 'payments', step: 'start', path: 'payments.raci.json' })
  assert.equal(t.metadata, undefined, 'the rows that only describe the shape are not brought back as extra fields')
  assert.equal(p.metadata, undefined)
  assert.equal(back.nodes.find((n) => n.id === 'check')!.attachments, undefined)
})

test('in a drawing from Visio, Document and Subprocess shapes keep their type and hyperlinks that go somewhere become files', () => {
  const masters = `<Masters ${NS}>${['Process', 'Document', 'Dynamic connector', 'Subprocess', 'Multi-document'].map((n, i) => `<Master ID="${i + 1}" NameU="${n}"/>`).join('')}</Masters>`
  const links = (rows: [string, string, string][]) => `<Section N="Hyperlink">${rows.map(([d, a, sub], i) => `<Row N="Row_${i + 1}"><Cell N="Description" V="${d}"/><Cell N="Address" V="${a}"/><Cell N="SubAddress" V="${sub}"/></Row>`).join('')}</Section>`
  const page = `<PageContents ${NS}><Shapes>
    ${box(10, 1, 2, 4, 'Receive order')}
    ${box(11, 2, 5, 4, 'Order form', links([['The form', 'https://example.com/forms/order.pdf', 'page=2'], ['Jump to page 2', '', 'Page-2'], ['', 'C:\\Forms\\order.xlsx', '']]) + data([['Can edit', 'Sales'], ['Readers', 'Warehouse, Finance']]))}
    ${box(12, 4, 8, 4, 'Fulfilment', data([['Process', 'fulfilment'], ['Hands off to', 'shipping']]))}
    ${box(13, 5, 11, 4, 'Packing slips', data([['Process', 'not a process']]))}
    ${line(20, 10, 11)}${line(21, 11, 12)}${line(22, 12, 13)}
  </Shapes><Connects>
    <Connect FromSheet="20" FromCell="BeginX" ToSheet="10"/><Connect FromSheet="20" FromCell="EndX" ToSheet="11"/>
    <Connect FromSheet="21" FromCell="BeginX" ToSheet="11"/><Connect FromSheet="21" FromCell="EndX" ToSheet="12"/>
    <Connect FromSheet="22" FromCell="BeginX" ToSheet="12"/><Connect FromSheet="22" FromCell="EndX" ToSheet="13"/>
  </Connects></PageContents>`
  const { file } = fromVsdx(pkg(page, masters), 'Orders')
  const by = (label: string) => file.nodes.find((n) => n.label === label)!
  assert.deepEqual(file.nodes.map((n) => [n.label, n.type]), [['Receive order', 'task'], ['Order form', 'document'], ['Fulfilment', 'process'], ['Packing slips', 'document']])
  const form = by('Order form')
  assert.deepEqual(form.attachments!.map((a) => [a.title, a.url]), [['The form', 'https://example.com/forms/order.pdf#page=2'], ['order.xlsx', 'C:\\Forms\\order.xlsx']], 'a jump to another page of the drawing has no address, so it is not a file')
  assert.deepEqual(form.attachments!.map((a) => a.id), ['a1', 'a2'])
  assert.deepEqual(roleNames(file, form.access?.editors), ['Sales'])
  assert.deepEqual(roleNames(file, form.access?.readers), ['Finance', 'Warehouse'])
  assert.deepEqual(by('Fulfilment').subprocess, { process: 'fulfilment' })
  assert.equal(by('Fulfilment').metadata, undefined)
  assert.equal(by('Packing slips').subprocess, undefined, 'a Process field on a shape that is not a sub-process is just a field')
  assert.deepEqual(by('Packing slips').metadata, { Process: 'not a process' })
})

test('a line that is not glued is joined by where it sits, and several processes become several pages', () => {
  const a: ProcessFile = {
    schemaVersion: 1, id: 'a', name: 'First', title: '01 First process', roles: [],
    legend: [{ label: 'Core Process', shape: 'subprocess', color: '#b7dd79' }, { label: 'Database', shape: 'database' }],
    metadata: { drawing: { page: '01 First' } },
    nodes: [
      { id: 'x', type: 'task', label: 'Collect', metadata: { box: { x: 1, y: 3, w: 2, h: 1 }, look: { shape: 'subprocess', color: '#b7dd79' } } },
      { id: 'y', type: 'task', label: 'File', metadata: { box: { x: 6, y: 3, w: 2, h: 1 } } },
    ],
    edges: [{ id: 'e1', source: 'x', target: 'y' }],
  }
  const b: ProcessFile = { schemaVersion: 1, id: 'b', name: 'Second', roles: [], nodes: [{ id: 'z', type: 'task', label: 'Alone' }], edges: [] }
  const { bytes } = toVsdxSet([a, b])
  const pages = vsdxPages(bytes)
  assert.deepEqual(pages.map((p) => p.name), ['01 First', 'Second'])
  // forget the glue: the line still touches both boxes
  const loose = drawingLinks(bytes)
  assert.deepEqual(loose, [['Collect', 'File']])
  const back = fromVsdx(bytes, 'First', { page: 0 }).file
  assert.equal(back.title, '01 First process')
  assert.deepEqual(back.legend, a.legend)
  assert.deepEqual(back.nodes.map((n) => n.label), ['Collect', 'File'])
  // a shape drawn as a sub-process is a sub-process step here (its shape comes with its type), and keeps its colour
  assert.equal(back.nodes[0].type, 'process')
  assert.deepEqual(back.nodes[0].metadata?.look, { color: '#b7dd79' })
})

/** The links of the first page once every Connect record is thrown away. */
function drawingLinks(bytes: Uint8Array): string[][] {
  const parts = unzipSync(bytes)
  parts['visio/pages/page1.xml'] = strToU8(strFromU8(parts['visio/pages/page1.xml']!).replace(/<Connects>.*<\/Connects>/, ''))
  const { file } = fromVsdx(zipSync(parts), 'x', { page: 0 })
  const name = (id: string) => file.nodes.find((n) => n.id === id)!.label
  return file.edges.map((e) => [name(e.source), name(e.target)])
}
