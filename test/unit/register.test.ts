import { test } from 'node:test'
import assert from 'node:assert/strict'
import sample from '../../src/sample.raci.json'
import { addStep, deleteRole, integrity, parseProcess, serialize, type ProcessFile } from '../../src/model'
import { outline, registerCsv, registerOf, safeLink } from '../../src/register'
import { validate } from '../../src/validate'

const base = () => structuredClone(sample) as ProcessFile

test('a document block keeps who looks after it and where it is kept, survives saving, and is not flagged as unlinked', () => {
  const made = addStep(base(), { type: 'document', label: 'Returns policy' })
  const role = made.file.roles[0].id
  const f: ProcessFile = {
    ...made.file,
    nodes: made.file.nodes.map((n) =>
      n.id === made.id
        ? { ...n, description: 'The 30-day policy', raci: { R: [role] }, access: { readers: [role] }, attachments: [{ id: 'a1', title: 'Policy', url: 'https://example.com/policy' }] }
        : n,
    ),
  }
  const again = parseProcess(serialize(f))
  assert.equal(again.nodes.find((n) => n.id === made.id)?.attachments?.[0].url, 'https://example.com/policy')
  assert.deepEqual(integrity(again), [])
  assert.ok(!validate(again, {}).some((i) => i.step === made.id))
})

test('deleting a role takes it off documents, and a missing role is caught', () => {
  const made = addStep(base(), { type: 'document' })
  const role = made.file.roles[0].id
  const f: ProcessFile = { ...made.file, nodes: made.file.nodes.map((n) => (n.id === made.id ? { ...n, access: { editors: [role] } } : n)) }
  assert.equal(deleteRole(f, role).nodes.find((n) => n.id === made.id)?.access?.editors?.length ?? 0, 0)
  const bad = { ...f, roles: f.roles.filter((r) => r.id !== role) }
  assert.ok(integrity(bad).some((m) => /editors uses missing role/.test(m)))
})

test('a step can stand for another process, and only by a name that is there', () => {
  const f = base()
  f.nodes[0].subprocess = { process: 'returns-management' }
  assert.equal(parseProcess(serialize(f)).nodes[0].subprocess?.process, 'returns-management')
  f.nodes[0].subprocess = { process: '' }
  assert.throws(() => parseProcess(JSON.stringify(f)), /subprocess must name a process/)
})

test('files from before the two lines were merged are read as the new fields, and nothing is lost', () => {
  const made = addStep(base(), { type: 'document', label: 'Returns policy' })
  const role = made.file.roles[0].id
  const legacy = structuredClone(made.file) as ProcessFile & { nodes: Record<string, unknown>[] }
  const doc = legacy.nodes.find((n) => n.id === made.id)!
  doc.record = { responsible: [role], readers: [role], editors: [role], link: 'https://example.com/policy' }
  legacy.nodes[0].opens = 'returns-management'
  const read = parseProcess(JSON.stringify(legacy))
  const step = read.nodes.find((n) => n.id === made.id)!
  assert.deepEqual(step.raci?.R, [role])
  assert.deepEqual(step.access, { editors: [role], readers: [role] })
  assert.equal(step.attachments?.[0].url, 'https://example.com/policy')
  assert.equal(read.nodes[0].subprocess?.process, 'returns-management')
  // the old names are gone from what is written next
  assert.ok(!/"record"|"opens"/.test(serialize(read)))
  // and a bad old value is still refused, as before
  legacy.nodes[0].opens = 'not valid!'
  assert.throws(() => parseProcess(JSON.stringify(legacy)), /opens must be/)
})

test('the register lists every document block across processes and exports CSV', () => {
  const a = addStep(base(), { type: 'document', label: 'Policy, v2' })
  const withRec: ProcessFile = {
    ...a.file,
    nodes: a.file.nodes.map((n) => (n.id === a.id ? { ...n, raci: { R: [a.file.roles[0].id] }, attachments: [{ id: 'a1', title: 'Policy', url: 'https://example.com/x' }] } : n)),
  }
  const b = addStep(base(), { type: 'document', label: 'Template' })
  const rows = registerOf([{ path: 'a.raci.json', file: withRec }, { path: 'b.raci.json', file: { ...b.file, id: 'other' } }])
  assert.equal(rows.length, 2)
  assert.equal(rows[0].responsible[0], withRec.roles[0].name)
  assert.deepEqual(rows[0].links, [{ title: 'Policy', url: 'https://example.com/x' }])
  const csv = registerCsv(rows)
  assert.match(csv, /"Policy, v2"/)
  assert.equal(safeLink('javascript:alert(1)'), undefined)
  assert.equal(safeLink('https://example.com/x'), 'https://example.com/x')
})

test('the outline puts a process under the one that opens it', () => {
  const a = { ...base(), id: 'overview' }
  const b = { ...base(), id: 'returns' }
  const c = { ...base(), id: 'alone' }
  a.nodes[0].subprocess = { process: 'returns' }
  assert.deepEqual(outline([b, c, a]).map((x) => [x.index, x.depth]), [[1, 0], [2, 0], [0, 1]])
  // a loop does not run forever
  b.nodes[0].subprocess = { process: 'overview' }
  assert.equal(outline([a, b]).length, 2)
})
