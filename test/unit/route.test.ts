import assert from 'node:assert/strict'
import { test } from 'node:test'
import { NODE_H, NODE_W } from '../../src/layout'
import { MemoryAdapter } from '../../src/storage/memory'
import { changesSince, keepBackup, keepVersion, readVersions } from '../../src/backups'
import { restyleEntry } from '../../src/legend'
import { dragCorner, dragStretch, hopsOf, pathOf, routes } from '../../src/route'
import { deleteSteps, groupSteps, moveEnd, regroup, setLook, ungroup } from '../../src/model'
import type { ProcessFile } from '../../src/types'

const block = (id: string, x: number, y: number) => ({ id, type: 'task' as const, label: id, position: { x, y } })
const process = (nodes: ReturnType<typeof block>[], edges: [string, string][]) =>
  ({ nodes, roles: [], edges: edges.map(([source, target], i) => ({ id: `e${i}`, source, target })) }) as unknown as ProcessFile

/** Which side of the block at x, y the point is on. */
const sideOf = (p: { x: number; y: number }, x: number, y: number) =>
  p.y === y ? 't' : p.y === y + NODE_H ? 'b' : p.x === x ? 'l' : p.x === x + NODE_W ? 'r' : '?'

test('a line from above and to the side goes into the near side, not round to a far one', () => {
  // the source is higher and well to the right: in at the top or the right, whichever is the shorter way
  const r = routes(process([block('a', 700, 0), block('b', 400, 260)], [['a', 'b']])).get('e0')!
  assert.ok(['t', 'r'].includes(sideOf(r.at(-1)!, 400, 260)))
  assert.ok(r.length <= 4, `two corners at most, got ${r.length - 2}`)
})

test('blocks side by side are joined straight across', () => {
  const r = routes(process([block('a', 0, 0), block('b', 400, 0)], [['a', 'b']])).get('e0')!
  assert.equal(r.length, 2)
  assert.equal(sideOf(r[0]!, 0, 0), 'r')
  assert.equal(sideOf(r[1]!, 400, 0), 'l')
})

test('a line back does not use the side another line comes in by', () => {
  const r = routes(process([block('a', 0, 0), block('b', 400, 0)], [['a', 'b'], ['b', 'a']]))
  const there = r.get('e0')!
  const back = r.get('e1')!
  assert.notEqual(sideOf(back[0]!, 400, 0), sideOf(there.at(-1)!, 400, 0))
  assert.notEqual(sideOf(back.at(-1)!, 0, 0), sideOf(there[0]!, 0, 0))
})

test('where two lines cross, the level one hops over', () => {
  const lines = new Map([
    ['flat', [{ x: 0, y: 50 }, { x: 200, y: 50 }]],
    ['upright', [{ x: 100, y: 0 }, { x: 100, y: 100 }]],
    ['touching', [{ x: 50, y: 50 }, { x: 50, y: 90 }]],
  ])
  const hops = hopsOf(lines)
  assert.deepEqual(hops.get('flat'), [{ x: 100, y: 50 }])
  assert.equal(hops.get('upright'), undefined)
  assert.match(pathOf(lines.get('flat')!, 7, hops.get('flat')).d, /L 94 50 A 6 6 0 0 1 106 50 L 200 50/)
  assert.match(pathOf([...lines.get('flat')!].reverse(), 7, hops.get('flat')).d, /L 106 50 A 6 6 0 0 0 94 50 L 0 50/)
})

test('a line shaped by hand goes through its corners, square to the blocks', () => {
  const file = process([block('a', 0, 0), block('b', 400, 300)], [['a', 'b']])
  file.edges[0]!.metadata = { via: [{ x: 300, y: 38 }, { x: 300, y: 338 }] }
  assert.deepEqual(routes(file).get('e0'), [{ x: NODE_W, y: 38 }, { x: 300, y: 38 }, { x: 300, y: 338 }, { x: 400, y: 338 }])
})

test('dragging a corner or a stretch keeps right angles', () => {
  const line = [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 80 }, { x: 200, y: 80 }]
  assert.deepEqual(dragCorner(line, 1, { x: 120, y: 10 }), [{ x: 120, y: 10 }, { x: 120, y: 80 }])
  assert.deepEqual(dragStretch(line, 1, { x: 150, y: 40 }), [{ x: 150, y: 0 }, { x: 150, y: 80 }])
  const moved = dragStretch(line, 0, { x: 50, y: -40 })
  assert.equal(moved.length, 3)
  assert.equal(moved[0]!.y, -40)
})

test('grouping draws a frame, and ungrouping or deleting its steps takes it away', () => {
  const file = process([block('a', 0, 0), block('b', 300, 0)], [['a', 'b']])
  const made = groupSteps(file, ['a', 'b'])!
  assert.equal(made.file.nodes.length, 3)
  assert.equal(ungroup(made.file, made.id).nodes.length, 2)
  assert.equal(deleteSteps(made.file, ['a', 'b']).nodes.length, 0)
  assert.deepEqual(setLook(file, ['a'], { color: '#fff' }).nodes[0]!.metadata, { look: { color: '#fff' } })
})

test('restyling a legend entry restyles the blocks drawn like it, and only those', () => {
  const file = process([block('a', 0, 0), block('b', 300, 0), block('c', 600, 0)], [])
  file.legend = [{ label: 'Task', shape: 'task', color: '#bfbfbf' }]
  file.nodes[0]!.metadata = { look: { color: '#bfbfbf' } }
  file.nodes[1]!.metadata = { look: { color: '#ff8674' } }
  const once = restyleEntry(file, 0, { color: '#ff8674' })
  assert.deepEqual(once.nodes[0]!.metadata, { look: { color: '#ff8674', entry: 'k1' } })
  assert.deepEqual(once.nodes[1]!.metadata, { look: { color: '#ff8674' } })
  const twice = restyleEntry(once, 0, { shape: 'note' })
  assert.deepEqual(twice.nodes[0]!.metadata, { look: { shape: 'note', color: '#ff8674', entry: 'k1' } })
  assert.deepEqual(setLook(twice, ['a'], { color: '#fff' }).nodes[0]!.metadata, { look: { shape: 'note', color: '#fff' } })
})

test('moving an end of a link rewires it, but never into a loop or a double', () => {
  const file = process([block('a', 0, 0), block('b', 300, 0), block('c', 600, 0)], [['a', 'b'], ['a', 'c']])
  file.edges[0]!.metadata = { via: [{ x: 200, y: 200 }] }
  const moved = moveEnd(file, 'e0', 'source', 'c')
  assert.deepEqual([moved.edges[0]!.source, moved.edges[0]!.target, moved.edges[0]!.metadata], ['c', 'b', undefined])
  assert.equal(moveEnd(file, 'e0', 'target', 'a'), file)
  assert.equal(moveEnd(file, 'e0', 'target', 'c'), file)
})

test('records with no links get lanes from who is responsible, filled a few across', () => {
  const file = process(Array.from({ length: 8 }, (_, i) => block(`r${i}`, 0, i * 100)), [])
  file.roles = [{ id: 'ops', name: 'Ops' }]
  for (const n of file.nodes) Object.assign(n, { type: 'document', raci: { R: ['ops'] } })
  const made = regroup(file, 'role')
  assert.deepEqual(made.lanes?.map((l) => l.name), ['Ops'])
  assert.equal(new Set(made.nodes.map((n) => n.position!.x)).size, 5)
})

test('versions are kept newest first, named ones for good, and the differences are put in words', async () => {
  const store = new MemoryAdapter()
  await keepVersion(store, 'a.raci.json', 'one', 'Signed off', true)
  for (let i = 0; i < 55; i++) await keepVersion(store, 'a.raci.json', `v${i}`)
  assert.equal(await keepVersion(store, 'a.raci.json', 'v54'), false)
  const kept = await readVersions(store, 'a.raci.json')
  assert.equal(kept[0]!.content, 'v54')
  assert.equal(kept.length, 31)
  assert.equal(await keepBackup(store, 'b.raci.json', 'x'), true)
  assert.equal(await keepBackup(store, 'b.raci.json', 'y'), false)
  assert.equal(kept.at(-1)!.label, 'Signed off')
  assert.equal((await store.list()).length, 0)

  const before = process([block('a', 0, 0), block('b', 300, 0)], [['a', 'b']])
  const after = structuredClone(before)
  after.nodes[0]!.label = 'New name'
  after.nodes[1]!.position = { x: 500, y: 0 }
  after.edges = []
  assert.deepEqual([...new Set(changesSince(before, after).map((c) => c.group))].sort(), ['Layout', 'Links', 'Steps'])
  assert.deepEqual(changesSince(before, before), [])
})
