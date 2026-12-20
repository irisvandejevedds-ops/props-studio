// Moving processes in and out: import, export and connecting to GitHub.
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  EXPORT_FORMATS, IMPORT_FORMATS, VSDX_MIME, exportText, fromVsdx, importText, isOldVisioName, isVisioName, mergeCsv, toVsdx,
  toVsdxSet, type ExportFormat, type ExportOptions, type ImportFormat, type ImportResult,
} from '../codecs'
import type { ExportNote } from '../changelog'
import { svgToPng } from '../codecs/image'
import { signingRoles, type Signer } from '../codecs/report'
import { toSvg } from '../codecs/svg'
import { isReviewText } from '../comments'
import { serialize, slug, type ProcessFile } from '../model'
import { parseRepo, savedConnections, type GitHubConfig, type SavedConnection } from '../storage/github'
import { describeError } from '../storage/types'
import { Switch, Seg } from './Dialogs'
import { Icon } from './icons'
import { Dialog, copyText, download, plural, printHtml, today, useKit } from './kit'

// ---- import ----

type Preview = { ok: true; result: ImportResult & { format: ImportFormat }; merged?: { updated: number } } | { ok: false; error: string }

export function ImportDialog(props: {
  open?: ProcessFile
  /** a file that was dropped on the window: read it as soon as the dialog opens */
  file?: File
  /** text that was pasted onto the diagram */
  text?: string
  onNew(file: ProcessFile, hint: string): Promise<boolean>
  onMerge(next: ProcessFile): void
  /** the text is a comments file from a reviewer, not a process */
  onReview(text: string): void
  onClose(): void
}) {
  const kit = useKit()
  const [text, setText] = useState(props.text ?? '')
  const [name, setName] = useState('')
  const [format, setFormat] = useState<ImportFormat | 'auto'>('auto')
  const [mode, setMode] = useState<'new' | 'merge'>('new')
  /** what was found while turning a Visio drawing into text */
  const [notes, setNotes] = useState<string[]>([])
  const [hover, setHover] = useState(false)
  const picker = useRef<HTMLInputElement>(null)

  const preview = useMemo<Preview | null>(() => {
    if (!text.trim()) return null
    if (isReviewText(text)) return { ok: false, error: 'This is a comments file from a reviewer, not a process. Close this and use Import comments in the ⋯ menu.' }
    try {
      const result = importText(text, { name, format: format === 'auto' ? undefined : format })
      if (mode === 'merge' && props.open) {
        if (result.format !== 'csv') return { ok: false, error: 'Only a RACI table (CSV) can update the open process.' }
        const m = mergeCsv(props.open, text)
        return { ok: true, result: { ...result, file: m.file, warnings: m.warnings }, merged: { updated: m.updated } }
      }
      return { ok: true, result: notes.length ? { ...result, warnings: [...notes, ...result.warnings] } : result }
    } catch (e) {
      return { ok: false, error: (e as Error).message }
    }
  }, [text, name, format, mode, notes, props.open])

  const read = async (f: File | undefined) => {
    if (!f) return
    if (isOldVisioName(f.name)) return kit.toast('That is an older Visio file (.vsd). In Visio choose File, Save As, and pick Visio Drawing (.vsdx), then import that.', 'error')
    if (isVisioName(f.name)) {
      if (f.size > 60_000_000) return kit.toast('That drawing is too big to read here (over 60 MB).', 'error')
      try {
        // a Visio drawing is turned into a process; what is shown, and imported, is that process
        const title = f.name.replace(/\.[^.]*$/, '').replace(/[-_]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase()) || 'Imported drawing'
        const made = fromVsdx(new Uint8Array(await f.arrayBuffer()), title)
        setText(serialize(made.file))
        setNotes(made.warnings)
        setName(f.name)
        setFormat('auto')
      } catch (e) {
        kit.toast((e as Error).message, 'error')
      }
      return
    }
    if (f.size > 5_000_000) return kit.toast('That file is too big to be a process (over 5 MB).', 'error')
    const body = await f.text()
    if (isReviewText(body)) return props.onReview(body)
    setText(body)
    setNotes([])
    setName(f.name)
    setFormat('auto')
  }

  useEffect(() => {
    if (props.file) void read(props.file)
    // only the file the dialog was opened with
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const go = async () => {
    if (!preview?.ok) return
    if (mode === 'merge' && props.open) {
      props.onMerge(preview.result.file)
      kit.toast(`Updated the RACI of ${plural(preview.merged?.updated ?? 0, 'step')}. You can undo this.`, 'success')
      props.onClose()
      return
    }
    props.onClose()
    const made = preview.result.file
    if (await props.onNew(made, name || 'Imported process')) {
      const notes = preview.result.warnings
      const more = notes.length > 1 ? ` (and ${notes.length - 1} more ${notes.length === 2 ? 'note' : 'notes'} in the import preview)` : ''
      kit.toast(`Imported “${made.name ?? made.id}”.${notes.length ? ` ${notes[0]}${more}` : ''}`, notes.length ? 'info' : 'success')
    }
  }

  const shown = preview?.ok ? preview.result : undefined
  const counts = shown ? [plural(shown.file.nodes.length, 'step'), plural(shown.file.edges.length, 'link'), plural(shown.file.roles.length, 'role'), plural(shown.file.lanes?.length ?? 0, 'lane')].join(', ') : ''
  return (
    <Dialog
      title="Import"
      size="large"
      onClose={props.onClose}
      footer={
        <>
          <button className="btn" onClick={props.onClose}>Cancel</button>
          <button className="btn primary" disabled={!preview?.ok} onClick={() => void go()}>{mode === 'merge' ? 'Update the open process' : 'Import as a new process'}</button>
        </>
      }
    >
      <div
        className={`dropzone${hover ? ' hover' : ''}`}
        onDragOver={(e) => (e.preventDefault(), setHover(true))}
        onDragLeave={() => setHover(false)}
        onDrop={(e) => (e.preventDefault(), setHover(false), void read(e.dataTransfer.files[0]))}
      >
        <Icon name="upload" size={22} />
        <p>Drop a file here, or <button className="link" onClick={() => picker.current?.click()}>choose one</button>. You can also paste text below.</p>
        <input ref={picker} type="file" hidden aria-label="Choose a file to import" accept=".json,.md,.markdown,.mmd,.mermaid,.csv,.tsv,.txt,.vsdx,.vsdm,text/*,application/json" onChange={(e) => (void read(e.target.files?.[0]), (e.target.value = ''))} />
      </div>
      <label className="field">
        <span>{name ? (isVisioName(name) ? `Read from the Visio drawing ${name}. This is what will be imported.` : `Text from ${name}`) : 'Paste a RACI table from Excel, a Mermaid flowchart, a Markdown note or a process file, or choose a Visio drawing'}</span>
        <textarea id="f-import-text" data-autofocus rows={8} spellCheck={false} value={text} placeholder={'Step,Clerk,Manager\nReceive invoice,R,I\nApprove,C,A/R'} onChange={(e) => (setText(e.target.value), setName(''), setNotes([]))} />
      </label>
      <div className="row2">
        <label className="field">
          <span>Format</span>
          <select id="f-import-format" value={format} onChange={(e) => setFormat(e.target.value as ImportFormat | 'auto')}>
            <option value="auto">Detect it for me{shown ? `: ${IMPORT_FORMATS.find((f) => f.id === shown.format)?.label}` : ''}</option>
            {IMPORT_FORMATS.map((f) => <option key={f.id} value={f.id}>{f.label}</option>)}
          </select>
        </label>
        {props.open && (
          <label className="field">
            <span>What to do with it</span>
            <select id="f-import-mode" value={mode} onChange={(e) => setMode(e.target.value as 'new' | 'merge')}>
              <option value="new">Open as a new process</option>
              <option value="merge">Update the RACI of “{props.open.name ?? props.open.id}” (table only)</option>
            </select>
          </label>
        )}
      </div>
      {preview && !preview.ok && <p className="problem" role="alert">{preview.error}</p>}
      {shown && (
        <div className="preview-box" role="status">
          <p><Icon name="check" size={15} /> <b>{mode === 'merge' && preview?.ok && preview.merged ? `Updates ${plural(preview.merged.updated, 'step')}` : `“${shown.file.name ?? shown.file.id}”`}</b> · {counts}</p>
          {shown.warnings.length > 0 && (
            <details open={shown.warnings.length <= 3}>
              <summary>{shown.warnings.length} {shown.warnings.length === 1 ? 'note' : 'notes'}</summary>
              <ul>{shown.warnings.slice(0, 12).map((w, i) => <li key={i}>{w}</li>)}{shown.warnings.length > 12 && <li>and {shown.warnings.length - 12} more</li>}</ul>
            </details>
          )}
        </div>
      )}
    </Dialog>
  )
}

// ---- export ----

const DELIMS = [[',', 'Comma'], [';', 'Semicolon'], ['\t', 'Tab']] as const

export function ExportDialog(props: { file: ProcessFile; path?: string; /** notes from the change log, which a Visio drawing can carry as comments */ notes?: { notes: ExportNote[]; dropped: number }; /** every process in the workspace, for exports that can cover them all */ all?: ProcessFile[]; /** a copy for signing was sent to print */ onSigned?(): void; onClose(): void }) {
  const { file } = props
  const kit = useKit()
  const [format, setFormat] = useState<ExportFormat>('json')
  const [scope, setScope] = useState<'this' | 'all'>('this')
  const [opts, setOpts] = useState<Required<Omit<ExportOptions, 'files' | 'resolved'>>>({
    markdown: { extras: true },
    csv: { delimiter: ',', roleIds: false, allSteps: false, lane: true, details: true },
    board: { group: 'lane', milestones: false, people: true, dependsOn: true, status: true, details: true, stepId: false, delimiter: ',' },
    svg: { theme: 'light', title: true },
    report: { byRole: true, details: true, signoff: false, signers: 'accountable' },
  })
  const [resolved, setResolved] = useState(true)
  const many = (props.all?.length ?? 0) > 1
  const files = scope === 'all' && props.all ? props.all : [file]
  const [scale, setScale] = useState(2)
  const [withNotes, setWithNotes] = useState(true)

  // the processes a step of this one stands for, and the ones those stand for: they can go in one drawing, a page each
  const linked = useMemo(() => {
    const byId = new Map((props.all ?? []).map((p) => [p.id, p]))
    const out = [file]
    for (let i = 0; i < out.length; i++) {
      for (const n of out[i]!.nodes) {
        const next = n.subprocess?.process ? byId.get(n.subprocess.process) : undefined
        if (next && !out.some((p) => p.id === next.id)) out.push(next)
      }
    }
    return out
  }, [file, props.all])
  const [pages, setPages] = useState<'this' | 'linked'>('linked')
  const drawn = pages === 'linked' ? linked : [file]

  // who signs: a preset, or a list typed here and remembered on this device
  const listKey = `raci.signers.${file.id}`
  const fromDrawing = useMemo(() => {
    const control = file.metadata?.documentControl as { drawing?: { signatories?: { title?: string; name?: string }[] } } | undefined
    const seen = new Set<string>()
    return (control?.drawing?.signatories ?? [])
      .map((p) => ({ title: p.title ?? '', name: p.name ?? '' }))
      .filter((p) => !seen.has(`${p.title}|${p.name}`) && !!seen.add(`${p.title}|${p.name}`))
  }, [file])
  const [people, setPeople] = useState<Signer[] | undefined>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(listKey) ?? 'null') as Signer[] | null
      return Array.isArray(saved) ? saved : undefined
    } catch {
      return undefined
    }
  })
  const choose = (next: Signer[] | undefined) => {
    setPeople(next)
    try {
      if (next) localStorage.setItem(listKey, JSON.stringify(next))
      else localStorage.removeItem(listKey)
    } catch {
      // nowhere to remember it: the list still applies to this export
    }
  }
  const setPerson = (i: number, patch: Partial<Signer>) => choose(people!.map((p, k) => (k === i ? { ...p, ...patch } : p)))
  const info = EXPORT_FORMATS.find((f) => f.id === format)!
  const base = (props.path?.split('/').pop() ?? '').replace(/\.raci\.json$/i, '') || slug(file.name ?? file.id, 'process')
  const fileName = format === 'json' ? `${base}.raci.json` : format === 'csv' ? `${base}-raci.csv` : format === 'board' ? `${scope === 'all' && many ? 'all-processes' : base}-board.csv` : format === 'comments' ? `${scope === 'all' && many ? 'all-processes' : base}-comments.csv` : format === 'pdf' ? `${base}-signoff.html` : format === 'report' ? (opts.report.signoff ? `${base}-signoff.html` : `${base}-report.html`) : `${base}${info.ext}`
  const patch = <K extends 'markdown' | 'csv' | 'board' | 'svg' | 'report'>(k: K, v: Partial<NonNullable<ExportOptions[K]>>) => setOpts((o) => ({ ...o, [k]: { ...o[k], ...v } }))

  const out = useMemo(() => {
    try {
      if (format === 'vsdx') {
        // the preview is the same diagram as a picture, in the light colours the drawing is made in
        const notes = withNotes && props.notes?.notes.length ? { notes: props.notes.notes, now: new Date().toISOString() } : {}
        const made = toVsdxSet(drawn, notes)
        const s = toSvg(file, { theme: 'light', title: false })
        return { text: s.text, bytes: made.bytes, warnings: made.warnings, width: s.width, height: s.height }
      }
      if (format === 'png') {
        const s = toSvg(file, opts.svg)
        return { text: s.text, bytes: undefined, warnings: [] as string[], width: s.width, height: s.height }
      }
      return { ...exportText(file, format, { ...opts, files, resolved, ...(format === 'report' || format === 'pdf' ? { report: { ...opts.report, date: today(), ...(people ? { people } : {}) } } : {}) }), bytes: undefined, width: 0, height: 0 }
    } catch (e) {
      return { text: '', bytes: undefined, warnings: [(e as Error).message], width: 0, height: 0 }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file, format, opts, files, resolved, people, pages, linked, withNotes, props.notes])
  const image = format === 'svg' || format === 'png' || format === 'vsdx'
  const isText = format !== 'png' && format !== 'vsdx'
  // inside another page (a preview, an embed) the browser often refuses downloads, so Copy matters more
  const embedded = useMemo(() => {
    try {
      return window.self !== window.top
    } catch {
      return true
    }
  }, [])

  const save = async () => {
    try {
      if (format === 'png') download(fileName, await svgToPng(out.text, out.width, out.height, scale), 'image/png')
      else if (format === 'vsdx' && out.bytes) download(fileName, new Blob([out.bytes as BlobPart], { type: VSDX_MIME }), VSDX_MIME)
      else download(fileName, out.text, info.mime)
    } catch (e) {
      kit.toast(`Could not make the file: ${describeError(e)}`, 'error')
    }
  }
  const copy = async () => kit.toast((await copyText(out.text)) ? 'Copied' : 'Copy was blocked. Download the file instead.', 'info')
  const print = async () => {
    if (!(await printHtml(out.text))) return void kit.toast('The browser would not print from here. Download the report and print it from there.', 'error')
    if (format === 'pdf' || opts.report.signoff) props.onSigned?.()
  }

  return (
    <Dialog
      title="Export"
      size="large"
      className="export"
      onClose={props.onClose}
      footer={
        <>
          <button className="btn" onClick={props.onClose}>Close</button>
          {isText && (!image || embedded) && <button className="btn" onClick={() => void copy()}><Icon name="copy" size={15} /> Copy</button>}
          {(format === 'report' || format === 'pdf') && !embedded && <button className={format === 'pdf' ? 'btn primary' : 'btn'} onClick={() => void print()}><Icon name="print" size={15} /> {format === 'pdf' ? 'Save as PDF' : opts.report.signoff ? 'Save as PDF to sign' : 'Print or save as PDF'}</button>}
          <button className={format === 'pdf' && !embedded ? 'btn' : 'btn primary'} onClick={() => void save()}><Icon name="download" size={15} /> Download {fileName}</button>
        </>
      }
    >
      {embedded && <p className="notice small">This page is open inside another page, which often blocks downloads. {isText ? 'If nothing downloads, use Copy and paste the text into a file.' : 'If nothing downloads, open the app in its own browser tab.'}</p>}
      <div className="export-grid">
        <fieldset className="formats">
          <legend>Format</legend>
          {EXPORT_FORMATS.map((f) => (
            <label key={f.id} className={`format${f.id === format ? ' on' : ''}`}>
              <input type="radio" name="export-format" checked={f.id === format} onChange={() => setFormat(f.id)} />
              <b>{f.label}</b>
              <span>{f.description}</span>
            </label>
          ))}
        </fieldset>
        <div className="export-side">
          <p className="hint"><b>Leaves out:</b> {info.loses}</p>
          <div className="options">
            {(format === 'report' || format === 'pdf') && (
              <>
                {format === 'pdf' && <p className="hint">In the print window that opens, choose <b>Save as PDF</b> as the printer. The last page has a signature line for each stakeholder, ready for an e-signing tool.</p>}
                <Switch checked={opts.report.byRole !== false} onChange={(byRole) => patch('report', { byRole })} label="List each role's steps" help="A short card per role: what it is responsible for, accountable for, and so on." />
                <Switch checked={opts.report.details !== false} onChange={(details) => patch('report', { details })} label="A table of every step" help="With its lane, description, time limit and notes." />
                {format === 'report' && <Switch checked={!!opts.report.signoff} onChange={(signoff) => patch('report', { signoff })} label="Approval page for signatures" help="A last page with a signature line for each stakeholder and a version fingerprint. Choose Save as PDF in the print window, then send the PDF for e-signing." />}
                {(format === 'pdf' || opts.report.signoff) && (
                  <>
                    <Row label="Who signs"><Seg label="Who signs" value={people ? 'list' : (opts.report.signers ?? 'accountable')} onChange={(v) => (v === 'list' ? choose(fromDrawing.length ? fromDrawing : signingRoles(file, opts.report.signers ?? 'accountable')) : (choose(undefined), patch('report', { signers: v as 'accountable' | 'all' })))} options={[['accountable', 'Accountable roles'], ['all', 'Every role'], ['list', 'My own list']]} /></Row>
                    {people && (
                      <div className="signers">
                        {people.map((p, i) => (
                          <div className="signer-row" key={i}>
                            <input aria-label={`Role of signer ${i + 1}`} placeholder="Role" value={p.title} onChange={(e) => setPerson(i, { title: e.target.value })} />
                            <input aria-label={`Name of signer ${i + 1}`} placeholder="Name (may be left blank)" value={p.name} onChange={(e) => setPerson(i, { name: e.target.value })} />
                            <button type="button" className="icon-btn danger" title="Remove" aria-label={`Remove signer ${i + 1}`} onClick={() => choose(people.filter((_, k) => k !== i))}><Icon name="trash" size={14} /></button>
                          </div>
                        ))}
                        <button type="button" className="btn small" onClick={() => choose([...people, { title: '', name: '' }])}><Icon name="plus" size={14} /> Add a signer</button>
                        {fromDrawing.length > 0 && <button type="button" className="link" onClick={() => choose(fromDrawing)}>Start again from the original sign-off block</button>}
                      </div>
                    )}
                  </>
                )}
              </>
            )}
            {format === 'vsdx' && props.notes && (props.notes.notes.length > 0 || props.notes.dropped > 0) && (
              <Switch
                checked={withNotes}
                onChange={setWithNotes}
                label={`Notes from the change log as comments (${props.notes.notes.length})`}
                help={`Each note goes on the step, link or lane it is about, marked with its version. Visio shows them under Review.${props.notes.dropped ? ` ${plural(props.notes.dropped, 'note')} on changes that are no longer in the log ${props.notes.dropped === 1 ? 'is' : 'are'} left out.` : ''}`}
              />
            )}
            {format === 'vsdx' && linked.length > 1 && <Row label="Pages"><Seg label="Pages" value={pages} onChange={(v) => setPages(v as 'this' | 'linked')} options={[['linked', `With the ${linked.length - 1} it opens`], ['this', 'This process only']]} /></Row>}
            {format === 'markdown' && <Switch checked={!!opts.markdown.extras} onChange={(extras) => patch('markdown', { extras })} label="Keep the layout and extra fields in a hidden comment" help="So the note can be opened here again without losing anything." />}
            {format === 'csv' && (
              <>
                <Row label="Separator"><Seg label="Separator" value={opts.csv.delimiter ?? ','} onChange={(delimiter) => patch('csv', { delimiter })} options={DELIMS} /></Row>
                <Switch checked={!!opts.csv.roleIds} onChange={(roleIds) => patch('csv', { roleIds })} label="Add role ids to the column headings" help="Makes an import after editing match the same roles." />
                <Switch checked={!!opts.csv.allSteps} onChange={(allSteps) => patch('csv', { allSteps })} label="Include start, decision and end steps" />
                <Switch checked={!!opts.csv.lane} onChange={(lane) => patch('csv', { lane })} label="Lane column" />
                <Switch checked={!!opts.csv.details} onChange={(details) => patch('csv', { details })} label="Description, time limit and notes columns" />
              </>
            )}
            {(format === 'board' || format === 'comments') && many && <Row label="Covers"><Seg label="Covers" value={scope} onChange={(v) => setScope(v as 'this' | 'all')} options={[['this', 'This process'], ['all', `All ${props.all!.length} processes`]]} /></Row>}
            {format === 'comments' && <Switch checked={resolved} onChange={setResolved} label="Include resolved comments" />}
            {format === 'board' && (
              <>
                <Row label="Group by"><Seg label="Group by" value={opts.board.group ?? 'lane'} onChange={(group) => patch('board', { group })} options={[['lane', 'Lane'], ['process', 'Process'], ['none', 'Nothing']]} /></Row>
                <Row label="Separator"><Seg label="Separator" value={opts.board.delimiter ?? ','} onChange={(delimiter) => patch('board', { delimiter })} options={DELIMS} /></Row>
                <Switch checked={!!opts.board.people} onChange={(people) => patch('board', { people })} label="Owner and RACI columns" />
                <Switch checked={!!opts.board.dependsOn} onChange={(dependsOn) => patch('board', { dependsOn })} label="Depends on column" />
                <Switch checked={!!opts.board.status} onChange={(status) => patch('board', { status })} label="Status column (Not started)" />
                <Switch checked={!!opts.board.details} onChange={(details) => patch('board', { details })} label="Description, time limit and notes columns" />
                <Switch checked={!!opts.board.milestones} onChange={(milestones) => patch('board', { milestones })} label="Include start, decision and end steps as milestones" />
                <Switch checked={!!opts.board.stepId} onChange={(stepId) => patch('board', { stepId })} label="Step id column" help="Handy for matching rows when you import changes back." />
              </>
            )}
            {image && format !== 'vsdx' && (
              <>
                <Row label="Colours"><Seg label="Colours" value={opts.svg.theme ?? 'light'} onChange={(theme) => patch('svg', { theme })} options={[['light', 'Light'], ['dark', 'Dark']]} /></Row>
                <Switch checked={opts.svg.title !== false} onChange={(title) => patch('svg', { title })} label="Process name above the diagram" />
              </>
            )}
            {format === 'png' && <Row label="Size"><Seg label="Size" value={String(scale) as '1' | '2' | '3'} onChange={(v) => setScale(Number(v))} options={[['1', 'Small'], ['2', 'Sharp'], ['3', 'Large']]} /></Row>}
          </div>
          {out.warnings.length > 0 && <ul className="warnings">{out.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>}
          <div className="export-preview" aria-label="Preview">
            {image
              ? <img alt="Preview of the diagram" src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(out.text)}`} />
              : format === 'report' || format === 'pdf'
                ? <iframe title="Preview of the report" sandbox="" srcDoc={out.text} />
                : <pre>{out.text.length > 40000 ? `${out.text.slice(0, 40000)}\n… (the file is longer than this preview)` : out.text}</pre>}
          </div>
        </div>
      </div>
    </Dialog>
  )
}

const Row = (props: { label: string; children: React.ReactNode }) => <div className="setting"><span className="setting-label">{props.label}</span>{props.children}</div>

// ---- GitHub ----

export function GitHubDialog(props: { prefill?: SavedConnection; onConnect(cfg: GitHubConfig, remember: boolean): Promise<boolean>; onClose(): void }) {
  const first = props.prefill ?? savedConnections()[0]
  const [repo, setRepo] = useState(first ? `${first.owner}/${first.repo}` : '')
  const [branch, setBranch] = useState(first?.branch ?? '')
  const [folder, setFolder] = useState(first?.path ?? '')
  const [token, setToken] = useState(props.prefill?.token ?? '')
  const [remember, setRemember] = useState(!!props.prefill?.token)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => {
    ;(props.prefill ? document.getElementById('f-gh-token') : input.current)?.focus()
  }, [props.prefill])

  const parsed = parseRepo(repo)
  const go = async () => {
    if (!parsed) return setError('Enter the repository as owner/name, or paste its address.')
    if (!token.trim()) return setError('A token is needed. See the steps below.')
    setBusy(true)
    setError(undefined)
    try {
      const done = await props.onConnect({ token: token.trim(), owner: parsed.owner, repo: parsed.repo, branch: branch.trim() || parsed.branch, path: folder.trim() || parsed.path }, remember)
      if (done) props.onClose()
    } catch (e) {
      setError(describeError(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog
      title="Connect to GitHub"
      onClose={props.onClose}
      footer={
        <>
          <button className="btn" onClick={props.onClose}>Cancel</button>
          <button className="btn primary" disabled={busy} onClick={() => void go()}>{busy ? 'Connecting…' : 'Connect'}</button>
        </>
      }
    >
      <form onSubmit={(e) => (e.preventDefault(), void go())} autoComplete="off">
        <label className="field">
          <span>Repository</span>
          <input ref={input} id="f-gh-repo" placeholder="owner/name  or  https://github.com/owner/name" value={repo} onChange={(e) => setRepo(e.target.value)} />
        </label>
        <div className="row2">
          <label className="field">
            <span>Branch <small>(optional)</small></span>
            <input id="f-gh-branch" placeholder={parsed?.branch ?? 'the default branch'} value={branch} onChange={(e) => setBranch(e.target.value)} />
          </label>
          <label className="field">
            <span>Folder <small>(optional)</small></span>
            <input id="f-gh-folder" placeholder={parsed?.path ?? 'the whole repository'} value={folder} onChange={(e) => setFolder(e.target.value)} />
          </label>
        </div>
        <label className="field">
          <span>Access token</span>
          <input id="f-gh-token" type="password" autoComplete="off" spellCheck={false} placeholder="github_pat_…" value={token} onChange={(e) => setToken(e.target.value)} />
        </label>
        <Switch checked={remember} onChange={setRemember} label="Remember the token on this device" help="Kept unencrypted in this browser so you do not have to paste it again. Leave it off on a shared computer. The repository name is always remembered, never the token unless you tick this." />
        {error && <p className="problem" role="alert">{error}</p>}
        <details className="how">
          <summary>How do I get a token?</summary>
          <ol>
            <li>On GitHub open <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener noreferrer">Settings → Developer settings → Fine-grained tokens → Generate new token</a>.</li>
            <li>Under <b>Repository access</b> choose <b>Only select repositories</b> and pick this one.</li>
            <li>Under <b>Permissions → Repository</b> set <b>Contents</b> to <b>Read and write</b>. Nothing else is needed.</li>
            <li>Give it an expiry date, generate it, and paste it above.</li>
          </ol>
          <p className="hint">The token is sent only to GitHub, from this page. Every save becomes a commit on the branch, and you can read the history on GitHub.</p>
        </details>
      </form>
    </Dialog>
  )
}
