import { test } from 'node:test'
import assert from 'node:assert/strict'
import sample from '../../src/sample.raci.json'
import { diffProcess, indexDiff, summarizeDiff } from '../../src/diff'
import {
  blankHistory, diffAgainstPrevious, historyPathFor, isHistoryPath, parseHistory, previousVersion, publish, sameProcess,
  serializeHistory, statusOf, trimHistory, versionDoc,
} from '../../src/versions'
import { addLink, addStep, deleteStep, moveStep, setLetters, updateLink, updateStep, addRole, setLaneColor, type ProcessFile } from '../../src/model'
import { isRelevantPath } from '../../src/storage/types'

const base = () => structuredClone(sample) as ProcessFile
const at = (d: number) => `2026-12-${String(10 + d).padStart(2, '0')}T09:00:00.000Z`

test('identical processes have no differences', () => {
  const d = diffProcess(base(), base())
  assert.equal(d.same, true)
  assert.equal(summarizeDiff(d), 'No changes')
  assert.deepEqual(d.steps, [])
})

test('steps added, removed and changed are told apart', () => {
  const was = base()
  let now = updateStep(was, 'check', (s) => ({ ...s, label: 'Check the invoice', sla: '2 days' }))
  const added = addStep(now, { label: 'Pay supplier', after: 'check' })
  now = deleteStep(added.file, 'terms')
  const d = diffProcess(was, now)
  const by = Object.fromEntries(d.steps.map((s) => [s.id, s]))
  assert.equal(by.check.kind, 'changed')
  assert.deepEqual(by.check.fields.map((f) => [f.field, f.from, f.to]), [['label', 'Check invoice', 'Check the invoice'], ['sla', undefined, '2 days']])
  assert.equal(by.terms.kind, 'removed')
  assert.equal(by[added.id].kind, 'added')
  assert.equal(d.same, false)
  assert.deepEqual(d.counts, { added: 1, removed: 1, changed: 1, moved: 0 })
  assert.match(summarizeDiff(d), /1 step added, 1 step removed, 1 changed/)
})

test('moving a step is not a change to the process', () => {
  const was = base()
  const now = moveStep(was, 'check', { x: 400, y: 20 })
  const d = diffProcess(was, now)
  assert.equal(d.same, true)
  assert.equal(d.counts.moved, 1)
  assert.equal(d.counts.changed, 0)
  assert.equal(d.steps[0].moved, true)
  assert.match(summarizeDiff(d), /Only layout changed \(1 step moved\)/)
})

test('who is involved: each letter added or removed is listed', () => {
  const was = base()
  const now = updateStep(was, 'check', (s) => setLetters(setLetters(s, 'clerk', []), 'mgr', ['R', 'A']))
  const d = diffProcess(was, now)
  const step = d.steps.find((s) => s.id === 'check')!
  const keys = step.raci.map((c) => `${c.kind}:${c.role}:${c.letter}`).sort()
  assert.ok(keys.some((k) => k.startsWith('removed:clerk')))
  assert.ok(keys.includes('added:mgr:R'))
  const cells = indexDiff(d).cells.get('check')!
  assert.ok(cells.get('mgr')!.some((c) => c.letter === 'R' && c.kind === 'added'))
  assert.ok(cells.get('clerk')!.every((c) => c.kind === 'removed'))
})

test('links, roles and lanes are compared by id', () => {
  const was = base()
  const first = was.edges[0]
  let now = updateLink(was, first.id, { label: 'Yes, approved' })
  now = addLink(now, 'received', 'terms', 'new').file ?? addLink(now, 'received', 'terms', 'new')
  now = addRole(now, 'Auditor').file
  now = setLaneColor(now, now.lanes![0].id, '#d1496b')
  const d = diffProcess(was, now)
  assert.equal(d.links.find((l) => l.id === first.id)!.kind, 'changed')
  assert.ok(d.links.some((l) => l.kind === 'added'))
  assert.deepEqual(d.roles.map((r) => r.kind), ['added'])
  assert.deepEqual(d.lanes.map((l) => [l.kind, l.fields[0].field]), [['changed', 'color']])
  const idx = indexDiff(d)
  assert.equal(idx.links.get(first.id)!.fields[0].to, 'Yes, approved')
})

test('with no earlier version everything is new', () => {
  const d = diffProcess(undefined, base())
  assert.equal(d.counts.added, base().nodes.length)
  assert.equal(d.counts.removed, 0)
  assert.equal(d.same, false)
})

test('removed steps are kept for drawing ghosts', () => {
  const was = base()
  const idx = indexDiff(diffProcess(was, deleteStep(was, 'terms')))
  assert.deepEqual(idx.removedSteps.map((s) => s.id), ['terms'])
  assert.ok(idx.removedLinks.length >= 1)
})

test('a new process is a draft with nothing to compare', () => {
  const h = blankHistory('invoice-approval')
  const st = statusOf(h, base())
  assert.deepEqual([st.state, st.number, st.label], ['draft', 1, 'v1 · WIP'])
  assert.equal(previousVersion(h, base()), undefined)
})

test('publishing stamps the next version, and editing afterwards makes a draft again', () => {
  let h = blankHistory('invoice-approval')
  const v1 = publish(h, base(), { at: at(1), note: '  First release ' })
  h = v1.history
  assert.equal(v1.entry!.n, 1)
  assert.equal(v1.entry!.note, 'First release')
  assert.equal(statusOf(h, base()).state, 'published')
  assert.equal(statusOf(h, base()).label, 'v1')
  const again = publish(h, base(), { at: at(2) })
  assert.equal(again.history, h)
  assert.equal(again.entry, undefined)

  const edited = updateStep(base(), 'check', (s) => ({ ...s, label: 'Check it' }))
  const st = statusOf(h, edited)
  assert.deepEqual([st.state, st.label], ['draft', 'v2 · WIP'])
  assert.equal(previousVersion(h, edited)!.n, 1)
  const { diff } = diffAgainstPrevious(h, edited)
  assert.equal(diff.counts.changed, 1)

  h = publish(h, edited, { at: at(3) }).history
  assert.deepEqual(h.versions.map((v) => v.n), [1, 2])
  assert.equal(statusOf(h, edited).label, 'v2')
  const against = diffAgainstPrevious(h, edited)
  assert.equal(against.base!.n, 1)
  assert.equal(against.diff.steps[0].id, 'check')
})

test('the history is a copy: later edits do not change it', () => {
  const doc = base()
  const { history } = publish(blankHistory('x'), doc, { at: at(1) })
  doc.nodes[0].label = 'Changed afterwards'
  assert.notEqual(history.versions[0].doc.nodes[0].label, 'Changed afterwards')
  assert.equal(versionDoc(history, 1)!.nodes[0].label, base().nodes[0].label)
  assert.equal(versionDoc(history, 9), undefined)
})

test('key order does not make two processes different', () => {
  const a = base()
  const flip = (x: unknown): unknown =>
    Array.isArray(x) ? x.map(flip) : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).reverse().map(([k, v]) => [k, flip(v)])) : x
  const b = flip(a) as ProcessFile
  assert.notEqual(JSON.stringify(a), JSON.stringify(b))
  assert.equal(sameProcess(a, b), true)
})

test('the browser keeps only what it needs to compare', () => {
  let h = blankHistory('x')
  for (let i = 1; i <= 5; i++) h = publish(h, updateStep(base(), 'check', (s) => ({ ...s, label: `v${i}` })), { at: at(i) }).history
  const t = trimHistory(h, 2)
  assert.deepEqual(t.versions.map((v) => v.n), [4, 5])
  assert.equal(trimHistory(t, 5), t)
  const next = publish(t, updateStep(base(), 'check', (s) => ({ ...s, label: 'six' })), { at: at(6) })
  assert.equal(next.entry!.n, 6)
})

test('the history file round-trips and refuses damage', () => {
  let h = publish(blankHistory('x'), base(), { at: at(1), note: 'first' }).history
  h = publish(h, updateStep(base(), 'check', (s) => ({ ...s, label: 'two' })), { at: at(2) }).history
  const text = serializeHistory(h)
  assert.deepEqual(parseHistory(text), JSON.parse(text))
  assert.equal(serializeHistory(parseHistory(text)), text)
  const edit = (f: (o: any) => void) => () => {
    const o = JSON.parse(text)
    f(o)
    return parseHistory(JSON.stringify(o))
  }
  assert.throws(() => parseHistory('nope'), /Not valid JSON/)
  assert.throws(edit((o) => (o.kind = 'workspace')), /not a history file/)
  assert.throws(edit((o) => (o.versions[1].n = 1)), /Duplicate version 1/)
  assert.throws(edit((o) => o.versions.reverse()), /out of order/)
  assert.throws(edit((o) => (o.versions[0].at = 'yesterday')), /needs a date/)
  assert.throws(edit((o) => (o.versions[0].doc = {})), /does not hold a process/)
})

test('the history file sits beside its process and is its own kind of file', () => {
  assert.equal(historyPathFor('ops/invoice.raci.json'), 'ops/invoice.raci-history.json')
  assert.equal(isHistoryPath('ops/invoice.raci-history.json'), true)
  assert.equal(isHistoryPath('ops/invoice.raci.json'), false)
  assert.equal(isRelevantPath('invoice.raci-history.json'), true)
})

test('the keys given to blocks and lines are not content: a process is still published after they are added', async () => {
  const { withRefs } = await import('../../src/refs')
  const plain = structuredClone(sample) as ProcessFile
  const keyed = withRefs(plain)
  assert.notEqual(keyed, plain, 'the sample has no keys yet')
  assert.ok(keyed.nodes.every((n) => typeof n.metadata?.ref === 'string'))
  assert.equal(sameProcess(plain, keyed), true)
  const d = diffProcess(plain, keyed)
  assert.equal(d.same, true)
  assert.equal(d.counts.changed, 0)
  const h = publish(blankHistory(plain.id), plain, { at: '2026-12-20T10:00:00Z', note: '' }).history
  assert.equal(statusOf(h, keyed).state, 'published')
  // a real edit still counts, keys or not
  assert.equal(statusOf(h, updateStep(keyed, keyed.nodes[0].id, (s) => ({ ...s, label: 'Renamed' }))).state, 'draft')
})
