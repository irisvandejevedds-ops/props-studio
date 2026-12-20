import { test } from 'node:test'
import assert from 'node:assert/strict'
import sample from '../../src/sample.raci.json'
import {
  addAttachment, addHandoff, addLink, addStep, copySteps, deleteRole, integrity, moveAttachment, parseProcess, pasteSteps, removeAttachment, removeHandoff,
  serialize, setAccess, accessOf, setStepType, setSubprocess, shapeProblems, updateAttachment, updateHandoff, updateStep, type ProcessFile,
} from '../../src/model'
import { detectPlatform, isPath, safeHref, shortAddress, titleFromAddress } from '../../src/attachments'
import { validate } from '../../src/validate'
import { buildCatalog, crossLinks, handoffTargets, linksOf, lookupFor, neighbours } from '../../src/catalog'
import {
  addGroup, addWorkspaceRole, assignProcess, blankWorkspace, deleteGroup, descendants, groupOf, groupPath, groupTree, moveGroup, parseWorkspace,
  serializeWorkspace, updateGroup, workspaceIntegrity,
} from '../../src/workspace'

const base = () => structuredClone(sample) as ProcessFile
const step = (f: ProcessFile, id: string) => f.nodes.find((n) => n.id === id)!

// ---- addresses ----

test('an address is recognised as a path or a web page, and the platform is worked out', () => {
  assert.equal(isPath('\\\\fileserver\\finance\\plan.docx'), true)
  assert.equal(isPath('C:\\Users\\ana\\plan.docx'), true)
  assert.equal(isPath('/Volumes/Team/plan.pdf'), true)
  assert.equal(isPath('~/Documents/plan.pdf'), true)
  assert.equal(isPath('https://example.com/a'), false)
  assert.equal(isPath('//server/share'), true)
  assert.equal(detectPlatform('https://contoso.sharepoint.com/sites/fin/Shared%20Documents/a.docx'), 'sharepoint')
  assert.equal(detectPlatform('https://docs.google.com/document/d/abc'), 'googledrive')
  assert.equal(detectPlatform('https://www.dropbox.com/s/abc/file.pdf'), 'dropbox')
  assert.equal(detectPlatform('https://acme.atlassian.net/wiki/spaces/FIN/pages/1'), 'confluence')
  assert.equal(detectPlatform('https://acme.atlassian.net/browse/FIN-1'), 'web')
  assert.equal(detectPlatform('https://github.com/acme/repo'), 'github')
  assert.equal(detectPlatform('\\\\server\\share\\a.docx'), 'networkshare')
  assert.equal(detectPlatform('smb://server/share'), 'networkshare')
  assert.equal(detectPlatform('/Volumes/Team/plan.pdf'), 'localfile')
  assert.equal(detectPlatform('https://example.com/policy'), 'web')
  assert.equal(detectPlatform('example.com/policy'), 'web')
  assert.equal(detectPlatform(''), 'other')
})

test('only web pages and mail are opened from the page; paths and scripts never are', () => {
  assert.equal(safeHref('https://example.com/a?b=1'), 'https://example.com/a?b=1')
  assert.equal(safeHref('example.com/policy'), 'https://example.com/policy')
  assert.equal(safeHref('mailto:ana@example.com'), 'mailto:ana@example.com')
  assert.equal(safeHref('javascript:alert(1)'), undefined)
  assert.equal(safeHref('JaVaScRiPt:alert(1)'), undefined)
  assert.equal(safeHref('data:text/html,<script>alert(1)</script>'), undefined)
  assert.equal(safeHref('vbscript:msgbox(1)'), undefined)
  assert.equal(safeHref('file:///etc/passwd'), undefined)
  assert.equal(safeHref('\\\\server\\share\\a.docx'), undefined)
  assert.equal(safeHref('/Volumes/Team/plan.pdf'), undefined)
  assert.equal(safeHref('not an address'), undefined)
  assert.equal(safeHref(''), undefined)
})

test('lists show a short form and a title can come from the address', () => {
  assert.equal(shortAddress('https://www.example.com/a/b/policy.pdf'), 'example.com/…/policy.pdf')
  assert.equal(shortAddress('https://example.com'), 'example.com')
  assert.equal(shortAddress('\\\\server\\share\\finance\\plan.docx'), '…/finance/plan.docx')
  assert.equal(titleFromAddress('https://example.com/docs/travel-policy'), 'travel policy')
  assert.equal(titleFromAddress('\\\\server\\share\\plan.docx'), 'plan.docx')
  assert.equal(titleFromAddress('https://example.com/files/travel-policy.docx'), 'travel-policy.docx', 'a file keeps its real name')
  assert.equal(titleFromAddress('https://example.com'), 'example.com')
})

// ---- attachments and access ----

test('attachments are added, edited, moved and removed one step at a time', () => {
  let s = step(base(), 'check')
  s = addAttachment(s, { url: '  https://example.com/docs/invoice-policy  ' })
  s = addAttachment(s, { url: '\\\\server\\finance\\template.xlsx', title: 'Template', platform: 'networkshare' })
  assert.equal(s.attachments!.length, 2)
  assert.equal(s.attachments![0].title, 'invoice policy', 'a page name reads with spaces')
  assert.equal(s.attachments![0].url, 'https://example.com/docs/invoice-policy')
  assert.equal(s.attachments![1].platform, 'networkshare')
  assert.notEqual(s.attachments![0].id, s.attachments![1].id)
  assert.equal(addAttachment(s, { url: '   ' }), s, 'an empty address adds nothing')
  s = updateAttachment(s, s.attachments![0].id, { title: 'Policy', platform: 'sharepoint' })
  assert.equal(s.attachments![0].title, 'Policy')
  s = updateAttachment(s, s.attachments![0].id, { platform: '' })
  assert.equal('platform' in s.attachments![0], false, 'an empty platform means "work it out"')
  s = moveAttachment(s, s.attachments![1].id, -1)
  assert.equal(s.attachments![0].title, 'Template')
  assert.equal(moveAttachment(s, s.attachments![0].id, -1), s, 'moving past the top changes nothing')
  s = removeAttachment(s, s.attachments![0].id)
  s = removeAttachment(s, s.attachments![0].id)
  assert.equal('attachments' in s, false, 'no empty list is left behind')
})

test('access: editing implies reading, and a role is never in both lists', () => {
  let s = step(base(), 'check')
  s = setAccess(s, 'clerk', 'editors')
  s = setAccess(s, 'mgr', 'readers')
  assert.deepEqual(s.access, { editors: ['clerk'], readers: ['mgr'] })
  assert.equal(accessOf(s, 'clerk'), 'editors')
  assert.equal(accessOf(s, 'mgr'), 'readers')
  assert.equal(accessOf(s, 'counsel'), 'none')
  s = setAccess(s, 'clerk', 'readers')
  assert.deepEqual(s.access, { readers: ['mgr', 'clerk'] }, 'moving a role between lists does not leave it in both')
  s = setAccess(s, 'mgr', 'none')
  s = setAccess(s, 'clerk', 'none')
  assert.equal('access' in s, false)
})

test('deleting a role takes it off every document, and pasting keeps access on the roles that came along', () => {
  let f = base()
  f = { ...f, nodes: [...f.nodes, { id: 'policy', type: 'document', label: 'Policy', raci: { R: ['clerk'], A: ['mgr'] }, access: { editors: ['clerk'], readers: ['counsel', 'mgr'] } }] }
  assert.deepEqual(integrity(f), [])
  const without = deleteRole(f, 'counsel')
  assert.deepEqual(step(without, 'policy').access, { editors: ['clerk'], readers: ['mgr'] })
  assert.deepEqual(integrity(without), [])
  // copy to a process that has none of the roles: the roles the document names come along
  const clip = copySteps(f, ['policy'])!
  assert.deepEqual(clip.roles.map((r) => r.id).sort(), ['clerk', 'counsel', 'mgr'])
  const other = parseProcess(JSON.stringify({ schemaVersion: 1, id: 'other', roles: [], nodes: [], edges: [] }))
  const done = pasteSteps(other, clip)
  assert.equal(done.file.roles.length, 3)
  assert.deepEqual(integrity(done.file), [])
  const pasted = done.file.nodes[0]
  assert.equal(pasted.type, 'document')
  assert.ok(pasted.access?.editors?.every((r) => done.file.roles.some((x) => x.id === r)))
})

test('a document or a process step takes part in the RACI like a task', () => {
  let f = base()
  const added = addStep(f, { type: 'document', label: 'Contract' })
  f = added.file
  assert.equal(step(f, added.id).type, 'document')
  const checks = validate(f).filter((i) => i.step === added.id).map((i) => i.rule)
  assert.ok(checks.includes('raci.noResponsible'))
  assert.ok(checks.includes('rec.noLocation'))
  f = updateStep(f, added.id, (s) => addAttachment({ ...s, raci: { R: ['clerk'], A: ['mgr'] } }, { url: 'https://example.com/contract' }))
  assert.deepEqual(validate(f).filter((i) => i.step === added.id).map((i) => i.rule), [], 'a document nobody links to is fine: a record does not have to sit in the flow')
  f = addLink(f, 'check', added.id)
  assert.deepEqual(validate(f).filter((i) => i.step === added.id), [])
  // "Nobody can edit" is off until someone asks for it
  assert.equal(validate(f, { 'rec.noEditor': true }).some((i) => i.rule === 'rec.noEditor' && i.step === added.id), true)
  // changing the type keeps what was entered, so changing back loses nothing
  const turned = setStepType(f, added.id, 'task')
  assert.deepEqual(step(turned, added.id).raci, { R: ['clerk'], A: ['mgr'] })
  assert.equal(step(turned, added.id).attachments!.length, 1)
})

// ---- links to other processes ----

function other(id: string, name: string): ProcessFile {
  return {
    schemaVersion: 1, id, name,
    roles: [{ id: 'clerk', name: 'AP Clerk' }],
    nodes: [
      { id: 'begin', type: 'start', label: 'Payment requested' },
      { id: 'pay', type: 'task', label: 'Pay', raci: { R: ['clerk'], A: ['clerk'] } },
      { id: 'receipt', type: 'document', label: 'Receipt', raci: { R: ['clerk'], A: ['clerk'] } },
      { id: 'finish', type: 'end', label: 'Paid' },
    ],
    edges: [{ id: 'e1', source: 'begin', target: 'pay' }, { id: 'e2', source: 'pay', target: 'receipt' }, { id: 'e3', source: 'receipt', target: 'finish' }],
  }
}

test('hand-offs and sub-processes are added once, edited and removed', () => {
  let s = step(base(), 'done')
  s = addHandoff(s, { process: 'payments', step: 'begin', path: 'payments.raci.json' }, ' paid invoice ')
  assert.equal(s.handoffs!.length, 1)
  assert.equal(s.handoffs![0].label, 'paid invoice')
  assert.equal(addHandoff(s, { process: 'payments', step: 'begin' }), s, 'the same hand-off twice adds nothing')
  s = addHandoff(s, { process: 'payments', step: 'receipt' })
  assert.equal(s.handoffs!.length, 2)
  s = updateHandoff(s, s.handoffs![0].id, { label: '' })
  assert.equal('label' in s.handoffs![0], false)
  s = removeHandoff(s, s.handoffs![0].id)
  s = removeHandoff(s, s.handoffs![0].id)
  assert.equal('handoffs' in s, false)
  let p = setSubprocess(step(base(), 'check'), { process: 'payments', path: 'payments.raci.json' })
  assert.deepEqual(p.subprocess, { process: 'payments', path: 'payments.raci.json' })
  p = setSubprocess(p, undefined)
  assert.equal('subprocess' in p, false)
})

test('the catalog finds processes by id, prefers the open copy, and reports two files claiming one id', () => {
  const a = base()
  const b = other('payments', 'Payments')
  const read = [{ path: 'b.raci.json', file: b }, { path: 'a.raci.json', file: a }, { path: 'broken.raci.json', problem: 'Not valid JSON' }]
  let cat = buildCatalog(read)
  assert.deepEqual(cat.entries.map((e) => e.path), ['a.raci.json', 'b.raci.json', 'broken.raci.json'])
  assert.equal(cat.byId.get('payments')?.path, 'b.raci.json')
  assert.equal(cat.byId.get('broken'), undefined)
  // the open process replaces what was read, so unsaved changes count
  const edited = { ...a, name: 'Edited name' }
  cat = buildCatalog(read, { path: 'a.raci.json', file: edited })
  assert.equal(cat.byId.get(a.id)!.file!.name, 'Edited name')
  // a process that has never been saved is still found
  cat = buildCatalog(read, { path: 'new.raci.json', file: other('fresh', 'Fresh') })
  assert.ok(cat.byId.has('fresh'))
  // two files, one id
  cat = buildCatalog([{ path: 'x.raci.json', file: other('same', 'X') }, { path: 'y.raci.json', file: other('same', 'Y') }])
  assert.equal(cat.byId.get('same')!.path, 'x.raci.json')
  assert.equal(cat.duplicates.get('same')!.length, 2)
  assert.equal(cat.duplicates.size, 1)
})

test('where a hand-off may go: ends reach starts and documents, other steps reach documents, never their own process', () => {
  const cat = buildCatalog([{ path: 'a.raci.json', file: base() }, { path: 'b.raci.json', file: other('payments', 'Payments') }])
  const fromEnd = handoffTargets(cat, step(base(), 'done'), 'invoice-approval').map((t) => t.step.id)
  assert.deepEqual(fromEnd, ['begin', 'receipt'])
  const fromTask = handoffTargets(cat, step(base(), 'check'), 'invoice-approval').map((t) => t.step.id)
  assert.deepEqual(fromTask, ['receipt'])
  assert.deepEqual(handoffTargets(cat, step(base(), 'done'), 'payments').map((t) => t.step.id), ['received'], 'seen from the other process, the first one offers its start')
})

test('links between processes are listed from both ends', () => {
  const a = base()
  a.nodes = a.nodes.map((n) => (n.id === 'done' ? addHandoff(n, { process: 'payments', step: 'begin' }, 'paid') : n.id === 'post' ? setSubprocess(n, { process: 'payments' }) : n))
  const cat = buildCatalog([{ path: 'a.raci.json', file: a }, { path: 'b.raci.json', file: other('payments', 'Payments') }])
  const all = crossLinks(cat)
  assert.equal(all.length, 2)
  assert.deepEqual(all.map((l) => l.kind).sort(), ['handoff', 'subprocess'])
  assert.ok(all.every((l) => l.found))
  const mine = linksOf(cat, 'invoice-approval')
  assert.equal(mine.outgoing.length, 2)
  assert.equal(mine.incoming.length, 0)
  assert.equal(linksOf(cat, 'payments').incoming.length, 2)
  assert.deepEqual(neighbours(cat, 'payments'), [{ process: 'invoice-approval', out: 0, in: 2 }])
})

test('checks follow a reference only when the catalog is known', () => {
  const a = base()
  a.nodes = a.nodes.map((n) => (n.id === 'done' ? addHandoff(n, { process: 'payments', step: 'begin' }) : n.id === 'post' ? { ...setSubprocess(n, { process: 'ghost' }), type: 'process' } : n))
  assert.equal(validate(a).some((i) => i.rule.startsWith('ref.')), false, 'without a catalog nothing is reported as missing')
  const cat = buildCatalog([{ path: 'a.raci.json', file: a }, { path: 'b.raci.json', file: other('payments', 'Payments') }])
  const issues = validate(a, undefined, lookupFor(cat))
  assert.deepEqual(issues.filter((i) => i.rule.startsWith('ref.')).map((i) => [i.rule, i.step]), [['ref.missingProcess', 'post']])
  // a hand-off to a step that is not there, and one that is neither a start nor a document
  const b = a
  b.nodes = b.nodes.map((n) => (n.id === 'done' ? { ...n, handoffs: [{ id: 'h1', process: 'payments', step: 'nowhere' }, { id: 'h2', process: 'payments', step: 'pay' }] } : n))
  const rules = validate(b, undefined, lookupFor(buildCatalog([{ path: 'a.raci.json', file: b }, { path: 'b.raci.json', file: other('payments', 'Payments') }]))).filter((i) => i.step === 'done').map((i) => i.rule)
  assert.deepEqual(rules.sort(), ['ref.missingStep', 'ref.wrongTarget'])
  // a process step with no process named
  const empty = { ...a, nodes: [...a.nodes, { id: 'sub', type: 'process', label: 'Sub', raci: { R: ['clerk'], A: ['mgr'] } }] }
  assert.ok(validate(empty).some((i) => i.rule === 'ref.noProcess' && i.step === 'sub'))
})

test('a process file with the new fields round-trips and the shape check catches mistakes', () => {
  const f = base()
  f.nodes = f.nodes.map((n) => {
    if (n.id === 'check') return addAttachment(setAccess(n, 'clerk', 'editors'), { url: 'https://example.com/a', title: 'A' })
    if (n.id === 'done') return addHandoff(n, { process: 'payments', step: 'begin', path: 'payments.raci.json' }, 'paid')
    if (n.id === 'post') return { ...setSubprocess(n, { process: 'payments' }), type: 'process' }
    return n
  })
  const text = serialize(f)
  assert.deepEqual(parseProcess(text), f)
  assert.equal(serialize(parseProcess(text)), text)
  const order = Object.keys(JSON.parse(text).nodes.find((n: { id: string }) => n.id === 'check'))
  assert.ok(order.indexOf('raci') < order.indexOf('attachments'), 'attachments come after the RACI in the file')
  const bad = JSON.parse(text)
  bad.nodes[1].attachments[0].url = 5
  assert.ok(shapeProblems(bad).length > 0)
  const dupe = JSON.parse(text)
  dupe.nodes[1].attachments.push({ ...dupe.nodes[1].attachments[0] })
  assert.throws(() => parseProcess(JSON.stringify(dupe)), /two attachments/)
  const ghost = JSON.parse(text)
  ghost.nodes[1].access = { editors: ['nobody'] }
  assert.throws(() => parseProcess(JSON.stringify(ghost)), /nobody/)
})

// ---- groups ----

test('groups hold processes by id, nest, and a process is in one group at a time', () => {
  let ws = blankWorkspace('Acme')
  const fin = addGroup(ws, 'Finance')
  ws = fin.ws
  const month = addGroup(ws, 'Month end', fin.id)
  ws = month.ws
  const hr = addGroup(ws, 'HR')
  ws = hr.ws
  assert.equal(addGroup(ws, 'Finance').id, 'finance-2', 'ids are unique')
  ws = assignProcess(ws, 'invoice-approval', fin.id)
  ws = assignProcess(ws, 'payroll', hr.id)
  assert.equal(groupOf(ws, 'invoice-approval')?.id, 'finance')
  ws = assignProcess(ws, 'invoice-approval', month.id)
  assert.equal(groupOf(ws, 'invoice-approval')?.id, 'month-end')
  assert.deepEqual(ws.groups!.find((g) => g.id === 'finance')!.processes, [])
  assert.deepEqual(groupPath(ws, month.id), ['Finance', 'Month end'])
  assert.deepEqual(groupTree(ws).map((n) => [n.group.name, n.children.map((c) => c.group.name)]), [['Finance', ['Month end']], ['HR', []]])
  assert.equal(assignProcess(ws, 'x', 'nope'), ws, 'an unknown group changes nothing')
  ws = assignProcess(ws, 'payroll', undefined)
  assert.equal(groupOf(ws, 'payroll'), undefined)
  ws = updateGroup(ws, month.id, { name: 'Close', description: 'Every month' })
  assert.equal(ws.groups!.find((g) => g.id === month.id)!.name, 'Close')
  assert.equal(updateGroup(ws, month.id, { name: '  ' }).groups!.find((g) => g.id === month.id)!.name, 'Close', 'a blank name is ignored')
})

test('a group cannot move inside itself; deleting one lifts what is inside it', () => {
  let ws = blankWorkspace('Acme')
  const a = addGroup(ws, 'A')
  const b = addGroup(a.ws, 'B', a.id)
  const c = addGroup(b.ws, 'C', b.id)
  ws = assignProcess(c.ws, 'p1', b.id)
  assert.deepEqual(descendants(ws, 'a'), ['b', 'c'])
  assert.equal(moveGroup(ws, 'a', 'c'), ws, 'cannot go inside its own group')
  assert.equal(moveGroup(ws, 'a', 'a'), ws)
  assert.equal(moveGroup(ws, 'a', 'missing'), ws)
  assert.equal(moveGroup(ws, 'c', undefined).groups!.find((g) => g.id === 'c')!.parent, undefined)
  const gone = deleteGroup(ws, 'b')
  assert.equal(gone.groups!.find((g) => g.id === 'c')!.parent, 'a', 'C moves up to where B was')
  assert.equal(groupOf(gone, 'p1'), undefined, 'its processes become ungrouped')
  assert.equal(deleteGroup(deleteGroup(deleteGroup(gone, 'a'), 'c'), 'zzz').groups, undefined, 'no empty list is left in the file')
})

test('groups survive the file, and a broken tree is reported', () => {
  let ws = blankWorkspace('Acme')
  ws = addWorkspaceRole(ws, 'Clerk').ws
  const g = addGroup(ws, 'Finance')
  ws = assignProcess(addGroup(g.ws, 'Month end', g.id).ws, 'invoice-approval', 'month-end')
  const text = serializeWorkspace(ws)
  assert.deepEqual(parseWorkspace(text), ws)
  assert.equal(serializeWorkspace(parseWorkspace(text)), text)
  assert.deepEqual(workspaceIntegrity(ws), [])
  const loop = JSON.parse(text)
  loop.groups[0].parent = 'month-end'
  assert.throws(() => parseWorkspace(JSON.stringify(loop)), /inside itself/)
  const orphan = JSON.parse(text)
  orphan.groups[1].parent = 'gone'
  assert.throws(() => parseWorkspace(JSON.stringify(orphan)), /missing group/)
  const dupe = JSON.parse(text)
  dupe.groups.push({ ...dupe.groups[0] })
  assert.throws(() => parseWorkspace(JSON.stringify(dupe)), /Duplicate group/)
  // a workspace written before groups existed still opens
  const old = JSON.parse(text)
  delete old.groups
  assert.equal(parseWorkspace(JSON.stringify(old)).groups, undefined)
})
