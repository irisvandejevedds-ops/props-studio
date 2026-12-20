import { test } from 'node:test'
import assert from 'node:assert/strict'
import sample from '../../src/sample.raci.json'
import { parseCsv } from '../../src/codecs/csv'
import { parseProcess, serialize, type ProcessFile } from '../../src/model'
import {
  addComment, allComments, applyImport, buildReviewFile, collectReview, isReviewText, makeComment, parseReview, planImport,
  removeComment, resolveComment, totalOpen,
} from '../../src/comments'

const base = () => structuredClone(sample) as ProcessFile
const stepId = (f: ProcessFile) => f.nodes[1].id

test('comments are added, resolved and removed on steps, links and the process', () => {
  let f = base()
  const c1 = makeComment('Dana', '  Who approves this?  ')
  assert.equal(c1.text, 'Who approves this?')
  f = addComment(f, { kind: 'step', id: stepId(f) }, c1)
  f = addComment(f, { kind: 'link', id: f.edges[0].id }, makeComment('Dana', 'Label this'))
  f = addComment(f, { kind: 'process' }, makeComment('Dana', 'Missing a returns path'))
  assert.equal(allComments(f).length, 3)
  assert.equal(totalOpen(f), 3)
  f = resolveComment(f, { kind: 'step', id: stepId(f) }, c1.id, true)
  assert.equal(totalOpen(f), 2)
  f = resolveComment(f, { kind: 'step', id: stepId(f) }, c1.id, false)
  assert.equal(totalOpen(f), 3)
  f = removeComment(f, { kind: 'step', id: stepId(f) }, c1.id)
  assert.equal(f.nodes[1].comments, undefined)
})

test('comments survive saving and reading, and bad ones are refused', () => {
  const f = addComment(base(), { kind: 'step', id: stepId(base()) }, makeComment('Dana', 'Hello'))
  const again = parseProcess(serialize(f))
  assert.equal(again.nodes[1].comments?.[0].text, 'Hello')
  const bad = JSON.parse(serialize(f))
  bad.nodes[1].comments = [{ id: 'x' }]
  assert.throws(() => parseProcess(JSON.stringify(bad)), /comment/)
})

test('a returned file brings comments in once, and orphans go to the process', () => {
  const sent = base()
  const reviewed = addComment(addComment(sent, { kind: 'step', id: stepId(sent) }, makeComment('Dana', 'Step note')), { kind: 'process' }, makeComment('Dana', 'Whole note'))
  const review = parseReview(JSON.stringify(buildReviewFile('Dana', collectReview('Dana', [reviewed]))))
  assert.equal(review.items.length, 2)
  assert.ok(isReviewText(JSON.stringify(review)))

  // the owner has since removed the step the first comment is on
  const mine = { ...base(), nodes: base().nodes.filter((n) => n.id !== stepId(sent)), edges: [] }
  let plan = planImport(review, [{ path: 'a.raci.json', file: mine }])
  assert.deepEqual(plan.map((p) => p.state), ['new', 'orphan'])
  const once = applyImport(mine, plan)
  assert.equal(once.comments?.length, 2)
  assert.match(once.comments![1].text, /no longer here/)

  plan = planImport(review, [{ path: 'a.raci.json', file: once }])
  assert.deepEqual(plan.map((p) => p.state), ['already', 'already'])
  assert.equal(applyImport(once, plan).comments?.length, 2)
})

test('a comment for a process that is not here is reported, not lost', () => {
  const review = parseReview(JSON.stringify(buildReviewFile('Dana', [{ process: 'other', comment: makeComment('Dana', 'Hi') }])))
  assert.equal(planImport(review, [{ path: 'a.raci.json', file: base() }])[0].state, 'no-process')
  assert.throws(() => parseReview('{"kind":"nope"}'), /not a Props Studio comments file/)
})

test('a review bundle starts clean, survives being put in a script tag, and reads back', async () => {
  const { makeBundle, bundleText, parseBundle } = await import('../../src/comments')
  const withNote = addComment(base(), { kind: 'process' }, makeComment('Me', 'private note'))
  const b = makeBundle([withNote], { title: ' Review </script> ', from: 'Jesse', note: 'Please look' })
  assert.equal(b.processes[0].comments, undefined)
  const text = bundleText(b)
  assert.ok(!text.includes('</script>') && !text.includes('<'))
  assert.equal(parseBundle(text).title, 'Review </script>')
  assert.throws(() => parseBundle('{"kind":"x"}'), /damaged/)
})

test('a comment about a RACI or a record keeps that through the file and the import', () => {
  const f = structuredClone(sample) as ProcessFile
  const step = f.nodes.find((n) => n.type === 'task')!
  const target = { kind: 'step', id: step.id } as const
  const c = { ...makeComment('Dana', 'Add a Consulted role'), about: 'raci' as const }
  const written = addComment(f, target, c)
  const back = parseReview(JSON.stringify(buildReviewFile('Dana', collectReview('Dana', [written]))))
  assert.equal(back.items[0].comment.about, 'raci')
  const plan = planImport(back, [{ path: 'a.raci.json', file: f }])
  assert.equal(applyImport(f, plan).nodes.find((n) => n.id === step.id)?.comments?.[0].about, 'raci')
  // when the step is gone it goes to the whole process, and no longer says it is about a RACI
  const gone = { ...f, nodes: f.nodes.filter((n) => n.id !== step.id), edges: [] }
  const orphan = applyImport(gone, planImport(back, [{ path: 'a.raci.json', file: gone }]))
  assert.equal(orphan.comments?.[0].about, undefined)
})

test('the comments CSV has a row per comment, and the all-process board has one header', async () => {
  const { toCommentsCsv } = await import('../../src/codecs/commentsCsv')
  const { toBoardCsvAll } = await import('../../src/codecs/board')
  const f = structuredClone(sample) as ProcessFile
  const step = f.nodes.find((n) => n.type === 'task')!
  const withC = addComment(addComment(f, { kind: 'step', id: step.id }, { ...makeComment('Dana', 'Add "Consulted", please'), about: 'raci' as const }), { kind: 'process' }, makeComment('Dana', 'Whole thing'))
  const rows = parseCsv(toCommentsCsv([withC]).text)
  assert.equal(rows.length, 3)
  assert.deepEqual(rows[0].slice(0, 4), ['Name', 'Process', 'On', 'About'])
  assert.ok(rows.some((r) => r[3] === 'RACI' && r[7] === 'Add "Consulted", please'))
  const b = parseCsv(toBoardCsvAll([f, { ...f, id: 'other', name: 'Other' }]).text)
  assert.equal(b.filter((r) => r[0] === 'Name').length, 1)
  assert.ok(b.some((r) => r[1] === 'Other'))
})

test('the sign-off page lists the accountable roles and a stable fingerprint', async () => {
  const { toReport, fingerprint } = await import('../../src/codecs/report')
  const f = structuredClone(sample) as ProcessFile
  const html = toReport(f, { signoff: true }).text
  assert.match(html, /<h2>Approval<\/h2>/)
  assert.ok(html.includes(fingerprint(f)))
  assert.equal(fingerprint(f), fingerprint(structuredClone(f)))
  assert.notEqual(fingerprint(f), fingerprint({ ...f, name: 'Changed' }))
  assert.doesNotMatch(toReport(f).text, /Approval/)
})

test('the "PDF to sign" export format always has the approval page, even with the report switch off', async () => {
  const { exportText, EXPORT_FORMATS } = await import('../../src/codecs')
  const { fingerprint } = await import('../../src/codecs/report')
  const f = structuredClone(sample) as ProcessFile
  assert.ok(EXPORT_FORMATS.some((x) => x.id === 'pdf' && /PDF/.test(x.label)))
  const html = exportText(f, 'pdf', { report: { signoff: false } }).text
  assert.match(html, /<h2>Approval<\/h2>/)
  assert.ok(html.includes(fingerprint(f)))
})
