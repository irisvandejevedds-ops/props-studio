// Word documents (.docx). Reading gives the paragraphs (with their style) and tables in order; writing makes a plain
// document from the same blocks. Pictures, comments and page layout are not carried. Nothing here needs a browser.
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { kid, kids, parseXml, type XNode } from './xml'

export const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
export const isDocxName = (name: string) => /\.docx$/i.test(name)

export type DocBlock =
  /** style is Word's own style id (Heading1, ListParagraph...); bullet marks a list item */
  | { kind: 'p'; text: string; style?: string; bullet?: boolean }
  | { kind: 'table'; rows: string[][] }

// ---- reading ----

function paragraphText(p: XNode): string {
  let out = ''
  const walk = (n: XNode) => {
    for (const c of n.children) {
      if (c.name === 't') out += c.text
      else if (c.name === 'tab') out += '\t'
      else if (c.name === 'br' || c.name === 'cr') out += '\n'
      else if (c.name === 'instrText' || c.name === 'delText' || c.name === 'pPr' || c.name === 'rPr') continue
      else walk(c)
    }
  }
  walk(p)
  return out
}

/** The paragraphs and tables of a document, in order. Throws an Error with a readable message when the file is not a document. */
export function readDocx(data: Uint8Array): DocBlock[] {
  let parts: Record<string, Uint8Array>
  try {
    parts = unzipSync(data, { filter: (f) => f.name === 'word/document.xml' && f.originalSize < 100_000_000 })
  } catch {
    throw new Error('This is not a Word document. Only .docx files can be read; open older .doc files in Word and save them as .docx first.')
  }
  if (!parts['word/document.xml']) throw new Error('This file is not a Word document: it has no word/document.xml inside.')
  const body = kid(parseXml(strFromU8(parts['word/document.xml'])).children[0], 'body')
  const blocks: DocBlock[] = []
  for (const n of body?.children ?? []) {
    if (n.name === 'p') {
      const ppr = kid(n, 'pPr')
      const style = kid(ppr, 'pStyle')?.attrs['w:val']
      const bullet = !!kid(ppr, 'numPr')
      blocks.push({ kind: 'p', text: paragraphText(n), ...(style ? { style } : {}), ...(bullet ? { bullet } : {}) })
    } else if (n.name === 'tbl') {
      blocks.push({ kind: 'table', rows: kids(n, 'tr').map((tr) => kids(tr, 'tc').map((tc) => kids(tc, 'p').map(paragraphText).join('\n'))) })
    }
  }
  return blocks
}

// ---- writing ----

const esc = (s: string) => s.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!)
const clean = (s: string) => s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
const PROLOG = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'

const runs = (text: string) =>
  clean(text)
    .split('\n')
    .map((line, i) => `${i ? '<w:r><w:br/></w:r>' : ''}${line.split('\t').map((seg, j) => `${j ? '<w:r><w:tab/></w:r>' : ''}${seg ? `<w:r><w:t xml:space="preserve">${esc(seg)}</w:t></w:r>` : ''}`).join('')}`)
    .join('')

const para = (b: Extract<DocBlock, { kind: 'p' }>) => {
  const style = b.style && /^[A-Za-z0-9]+$/.test(b.style) ? `<w:pStyle w:val="${b.style}"/>` : ''
  const num = b.bullet ? '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>' : ''
  return `<w:p>${style || num ? `<w:pPr>${style}${num}</w:pPr>` : ''}${runs(b.text)}</w:p>`
}

const table = (b: Extract<DocBlock, { kind: 'table' }>) => {
  const cols = Math.max(1, ...b.rows.map((r) => r.length))
  const width = Math.floor(9360 / cols)
  const cell = (t: string) => `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/></w:tcPr>${t.split('\n').map((line) => `<w:p>${runs(line)}</w:p>`).join('')}</w:tc>`
  return `<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid>${Array.from({ length: cols }, () => `<w:gridCol w:w="${width}"/>`).join('')}</w:tblGrid>${b.rows.map((r) => `<w:tr>${Array.from({ length: cols }, (_, i) => cell(r[i] ?? '')).join('')}</w:tr>`).join('')}</w:tbl>`
}

const STYLES = `${PROLOG}<w:styles ${W}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/><w:sz w:val="22"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="264" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="240"/></w:pPr><w:rPr><w:b/><w:sz w:val="40"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="320" w:after="120"/></w:pPr><w:rPr><w:b/><w:sz w:val="32"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="240" w:after="80"/></w:pPr><w:rPr><w:b/><w:sz w:val="26"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="200" w:after="60"/></w:pPr><w:rPr><w:b/><w:sz w:val="23"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:pPr><w:ind w:left="720"/></w:pPr></w:style>
<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/><w:left w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/><w:right w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/></w:tblBorders></w:tblPr></w:style></w:styles>`

const NUMBERING = `${PROLOG}<w:numbering ${W}><w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`

/** A document made of these paragraphs and tables. */
export function writeDocx(blocks: DocBlock[]): Uint8Array {
  const body = blocks.map((b) => (b.kind === 'p' ? para(b) : table(b))).join('')
  return zipSync({
    '[Content_Types].xml': strToU8(`${PROLOG}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/></Types>`),
    '_rels/.rels': strToU8(`${PROLOG}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="word/document.xml"/></Relationships>`),
    'word/_rels/document.xml.rels': strToU8(`${PROLOG}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/styles" Target="styles.xml"/><Relationship Id="rId2" Type="${REL}/numbering" Target="numbering.xml"/></Relationships>`),
    'word/document.xml': strToU8(`${PROLOG}<w:document ${W}><w:body>${body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>`),
    'word/styles.xml': strToU8(STYLES),
    'word/numbering.xml': strToU8(NUMBERING),
  })
}

/** The text of the blocks, paragraphs one to a line and table rows tab-separated: for reading and comparing. */
export const docText = (blocks: DocBlock[]): string[] => blocks.flatMap((b) => (b.kind === 'p' ? [b.text] : b.rows.map((r) => r.join('\t'))))
