import { test } from 'node:test'
import assert from 'node:assert/strict'
import { toReport } from '../../src/codecs/report'
import { toSvg } from '../../src/codecs/svg'
import { setProcessInfo } from '../../src/model'
import type { ProcessFile } from '../../src/types'

const base = {
  version: 1,
  id: 'p',
  name: 'File name',
  roles: [{ id: 'lead', name: 'Lead' }],
  nodes: [{ id: 'a', type: 'task', label: 'Do it', raci: { A: ['lead'] }, metadata: { look: { shape: 'database', color: '#fcb762' } } }],
  edges: [],
} as unknown as ProcessFile

test('a title and a legend are drawn, and a step takes its colour', () => {
  const file = setProcessInfo(base, { title: 'Title on the drawing', legend: [{ label: 'Database', shape: 'database', color: '#fcb762' }] })
  const svg = toSvg(file, { title: true }).text
  assert.match(svg, /Title on the drawing/)
  assert.match(svg, />Database</)
  assert.equal(svg.split('fill="#fcb762"').length - 1, 2)
  assert.equal(setProcessInfo(file, { legend: [] }).legend, undefined)
})

test('the signature page takes the signers that were typed in', () => {
  const page = toReport(base, { signoff: true, people: [{ title: 'Operations Lead', name: 'A. Person' }] }).text
  assert.match(page, /<th scope="row">Operations Lead<\/th><td>A\. Person<\/td>/)
  assert.match(toReport(base, { signoff: true }).text, /<th scope="row">Lead<\/th><td><\/td>/)
})
