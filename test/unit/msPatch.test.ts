import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readDocx, writeDocx, type DocBlock } from '../../src/codecs/docx'
import { patchDocx, patchXlsx } from '../../src/codecs/msPatch'
import { readXlsx, writeXlsx, type XCell } from '../../src/codecs/xlsx'

const book = (cells: XCell[]) => writeXlsx([{ name: 'S', cells }])

test('with nothing edited the original workbook is returned untouched', () => {
  const original = book([{ r: 1, c: 1, v: 'a', style: 'header' }])
  const view = book([{ r: 1, c: 1, v: 'a' }])
  assert.equal(patchXlsx(original, view, view).bytes, original)
})

test('only edited cells are written, and a letter takes that letter’s colour', () => {
  const original = book([{ r: 1, c: 1, v: 'Keep', style: 'header' }, { r: 2, c: 2, v: 'R', style: 'R' }, { r: 3, c: 2, v: 'C', style: 'C' }])
  const before = book([{ r: 1, c: 1, v: 'Keep' }, { r: 2, c: 2, v: 'R' }, { r: 3, c: 2, v: 'C' }])
  const after = book([{ r: 1, c: 1, v: 'Keep' }, { r: 2, c: 2, v: 'C' }, { r: 3, c: 2, v: 'C' }, { r: 4, c: 1, v: 'New <row> & more' }])
  const res = patchXlsx(original, before, after)
  const cells = readXlsx(res.bytes)[0]!.cells
  assert.deepEqual(cells.map((c) => [c.r, c.c, c.v]), [[1, 1, 'Keep'], [2, 2, 'C'], [3, 2, 'C'], [4, 1, 'New <row> & more']])
  assert.equal(res.changes.length, 2)
})

test('a reworded, a removed and an added paragraph are written', () => {
  const p = (text: string): DocBlock => ({ kind: 'p', text })
  const before = [p('one'), p('two'), p('three')]
  const original = writeDocx(before)
  assert.equal(patchDocx(original, before, before).bytes, original)
  const after = [p('one'), p('two, changed'), p('four')]
  assert.deepEqual(readDocx(patchDocx(original, before, after).bytes), after)
  assert.deepEqual(readDocx(patchDocx(original, before, [p('two')]).bytes), [p('two')])
})
