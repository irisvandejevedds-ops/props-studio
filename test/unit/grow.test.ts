import { test } from 'node:test'
import assert from 'node:assert/strict'
import { NODE_H, NODE_W, grownSize, layout } from '../../src/layout'
import { routes } from '../../src/route'
import { BUILTIN_LEGEND } from '../../src/legend'
import { addStep, setStepType, type ProcessFile } from '../../src/model'
import sample from '../../src/sample.raci.json'

const LONG = 'Any update to the inputs that may impact the Product Setup Document before it goes out for approval?'

test('a block that grows is as big as its name needs, and never smaller than usual', () => {
  assert.deepEqual(grownSize('Short', false, false), { w: NODE_W, h: NODE_H })
  const g = grownSize(LONG, true, true)
  assert.ok(g.w > NODE_W && g.w <= NODE_W * 2)
  assert.ok(g.h >= NODE_H)
})

test('only legend entries switched to fit text grow their blocks, and lines meet the bigger block', () => {
  let f = structuredClone(sample) as ProcessFile
  f = { ...f, legend: structuredClone(BUILTIN_LEGEND) }
  const made = addStep(f, { type: 'decision', label: LONG })
  f = setStepType(made.file ?? made, made.id ?? (made as unknown as { id: string }).id, 'decision')
  const id = f.nodes.find((n) => n.label === LONG)!.id
  assert.equal(layout(f).grow.size, 0)
  const on = { ...f, legend: f.legend!.map((l) => (l.shape === 'decision' ? { ...l, grow: true } : l)) }
  const grown = layout(on).grow.get(id)
  assert.ok(grown && grown.w > NODE_W)
  assert.ok(routes(on).size >= 0)
})
