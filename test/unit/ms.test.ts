import { test } from 'node:test'
import assert from 'node:assert/strict'
import { docText, readDocx, writeDocx, type DocBlock } from '../../src/codecs/docx'
import { toRaciWorkbook } from '../../src/codecs/msExport'
import { parseRaciSheet } from '../../src/codecs/raciSheet'
import { gridOf, readXlsx, writeXlsx, type XSheet } from '../../src/codecs/xlsx'
import type { ProcessFile } from '../../src/types'

test('a workbook written and read again keeps text, numbers, dates and merged ranges', () => {
  const sheet: XSheet = {
    name: 'Sheet A',
    cells: [
      { r: 1, c: 1, v: 'Title & <more>' },
      { r: 2, c: 3, v: 42 },
      { r: 3, c: 2, v: 46350, date: true },
    ],
    merges: ['A1:B1'],
  }
  const [back] = readXlsx(writeXlsx([sheet]))
  assert.equal(back.name, 'Sheet A')
  assert.deepEqual(gridOf(back)[0].slice(0, 2), ['Title & <more>', ''])
  assert.equal(back.cells.find((c) => c.r === 2 && c.c === 3)?.v, 42)
  assert.equal(back.cells.find((c) => c.r === 3 && c.c === 2)?.date, true)
  assert.deepEqual(back.merges, ['A1:B1'])
})

test('a Word document written and read again keeps headings, bullets and tables in order', () => {
  const blocks: DocBlock[] = [
    { kind: 'p', text: 'Areas of improvement', style: 'Title' },
    { kind: 'p', text: 'First point', style: 'ListParagraph', bullet: true },
    { kind: 'table', rows: [['a', 'b'], ['c', 'd']] },
  ]
  assert.deepEqual(docText(readDocx(writeDocx(blocks))), ['Areas of improvement', 'First point', 'a\tb', 'c\td'])
})

/** A small RACI sheet in the layout Active uses: roles across, departments under them, rows, comments, a control block. */
const raciSheet = (): XSheet => ({
  name: 'RACI Discipline_v1',
  merges: ['D3:E3', 'C2:C3'],
  cells: [
    { r: 2, c: 1, v: 'RACI Matrix for Test Process' },
    { r: 2, c: 3, v: 'Lead' },
    { r: 2, c: 4, v: 'Designer' },
    { r: 2, c: 5, v: 'Engineer' },
    { r: 3, c: 1, v: 'Activities' },
    { r: 3, c: 2, v: 'Process/Sub-Process' },
    { r: 3, c: 4, v: 'Design' },
    { r: 3, c: 6, v: 'Comments / Reference' },
    { r: 4, c: 1, v: '1' },
    { r: 4, c: 2, v: 'Intake' },
    { r: 5, c: 1, v: '1.1' },
    { r: 5, c: 2, v: 'Collect the brief' },
    { r: 5, c: 3, v: 'A' },
    { r: 5, c: 4, v: 'R/A' },
    { r: 5, c: 5, v: 'I' },
    { r: 5, c: 6, v: 'Doc: Brief' },
    { r: 6, c: 1, v: 'Decision' },
    { r: 6, c: 2, v: 'Brief complete? Yes: It Goes to Step_1.2' },
    { r: 8, c: 5, v: 'Document Number:' },
    { r: 8, c: 7, v: 'RAC-001' },
    { r: 9, c: 5, v: 'Date:' },
    { r: 9, c: 7, v: 46350, date: true },
  ],
})

test('a RACI sheet is read by its header, whatever columns the roles are in', () => {
  const p = parseRaciSheet(raciSheet())
  // a merged department heading covers every column it spans
  assert.deepEqual(p.roles.map((r) => [r.name, r.department]), [['Lead', undefined], ['Designer', 'Design'], ['Engineer', 'Design']])
  assert.equal(p.commentCol, 6)
  assert.deepEqual(p.rows.map((r) => r.kind), ['section', 'step', 'decision'])
  assert.deepEqual(p.rows[1].letters, { 3: ['A'], 4: ['R', 'A'], 5: ['I'] })
  assert.equal(p.rows[1].comment, 'Doc: Brief')
  assert.deepEqual(p.control.map((c) => [c.label, c.value, c.date ?? false]), [['Document Number', 'RAC-001', false], ['Date', 46350, true]])
})

test('a RACI sheet is written back to the same rows and columns, with edits included', () => {
  const p = parseRaciSheet(raciSheet())
  const roles = p.roles.map((r, i) => ({ id: `r${i}`, name: r.name }))
  const overview: ProcessFile = {
    schemaVersion: 1,
    id: 'o',
    roles,
    nodes: [],
    edges: [],
    metadata: {
      raciSheet: {
        sheetName: p.sheetName, merges: p.merges, headRow: p.headRow, title: p.title, headings: p.headings, commentCol: p.commentCol,
        roleColumns: p.roles.map((r, i) => ({ col: r.col, role: `r${i}`, ...(r.department ? { department: r.department } : {}) })),
        titleRows: [], sections: [{ row: 4, code: '1', label: 'Intake' }],
      },
      documentControl: { raci: p.control },
    },
  }
  const step = p.rows[1]
  const part: ProcessFile = {
    schemaVersion: 1, id: 's', roles, edges: [],
    nodes: [
      // the engineer is now Responsible too
      { id: 'a', type: 'task', label: '1.1 Collect the brief', raci: { A: ['r0', 'r1'], R: ['r1', 'r2'], I: [] }, metadata: { raciRow: { row: step.row, kind: 'step', code: '1.1', text: step.label }, raciComment: step.comment } },
      { id: 'b', type: 'decision', label: 'Brief complete?', metadata: { raciRow: { row: 6, kind: 'decision', text: p.rows[2].label } } },
    ],
  }
  const out = toRaciWorkbook(overview, [part])
  const back = gridOf(readXlsx(out.bytes)[0])
  assert.equal(back[1][0], 'RACI Matrix for Test Process')
  assert.equal(back[4][0], '1.1')
  assert.deepEqual(back[4].slice(2, 6), ['A', 'A/R', 'R', 'Doc: Brief'])
  assert.equal(back[5][0], 'Decision')
  assert.equal(back[7][4], 'Document Number:')
  assert.equal(back[7][6], 'RAC-001')
  assert.deepEqual(readXlsx(out.bytes)[0].merges, ['D3:E3', 'C2:C3'])
})
