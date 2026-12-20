// The review copy: processes baked into the page, read only, where a reviewer adds comments and sends them back.
import { useEffect, useMemo, useRef, useState } from 'react'
import { ReactFlowProvider } from '@xyflow/react'
import { openCount, totalOpen, type Target } from '../comments'
import { outline, registerOf, type RegisterRow } from '../register'
import { Dock } from './Dock'
import { bundleText, collectReview, buildReviewFile, makeBundle, parseBundle, type ReviewBundle } from '../comments'
import { lettersFor, slug } from '../model'
import { SettingsProvider, useSettings } from '../settings'
import type { ProcessFile } from '../types'
import { Canvas, type Selection } from './Canvas'
import { CommentList, CommentThread } from './Comments'
import { Icon } from './icons'
import { Dialog, KitProvider, download, plural, useKit, useWide } from './kit'
import { LETTER_NAMES, LETTER_ORDER } from './Matrix'
import { RaciTable, RegisterTable } from './Register'
import { StepFacts } from './StepFacts'

const NOOP = () => {}
const SETTINGS = { edgeStyle: 'smoothstep', snap: false, minimap: false, nodeDetail: 'responsible', blockText: 'auto' } as const
const NO_ISSUES = new Map<string, string[]>()

// ---- making the page ----

/** This very page, with the processes put inside. Works from the one-file build, which is the app plus its styles in one HTML file. */
export function buildReviewHtml(bundle: ReviewBundle): string {
  const scripts = Array.from(document.querySelectorAll<HTMLScriptElement>('script:not([src]):not([type])'))
  const app = scripts.sort((a, b) => b.textContent!.length - a.textContent!.length)[0]?.textContent
  const css = Array.from(document.querySelectorAll('head style')).map((s) => s.textContent).join('\n')
  if (!app || app.length < 50_000 || !css) throw new Error('Open Props Studio from the single file (props-studio.html) to make a review copy.')
  const fonts = Array.from(document.querySelectorAll<HTMLLinkElement>('head link[rel="stylesheet"]')).map((l) => `<link rel="stylesheet" href="${l.href}">`).join('\n')
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${bundle.title.replace(/[<&>]/g, '')} · Props Studio review</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
${fonts}
<style>
${css}
</style>
</head>
<body>
<div id="root"></div>
<script id="review-data" type="application/json">${bundleText(bundle)}</script>
<script>
${app}
</script>
</body>
</html>
`
}

export function ReviewExportDialog(props: { load(): Promise<{ path: string; file: ProcessFile }[]>; current?: string; onClose(): void }) {
  const kit = useKit()
  const { settings, set } = useSettings()
  const [homes, setHomes] = useState<{ path: string; file: ProcessFile }[]>()
  const [skip, setSkip] = useState<Set<string>>(new Set())
  const [title, setTitle] = useState('Aftersales process review')
  const [from, setFrom] = useState(settings.author ?? '')
  const [note, setNote] = useState('')
  useEffect(() => { void props.load().then(setHomes).catch(() => setHomes([])) }, []) // eslint-disable-line react-hooks/exhaustive-deps
  const picked = (homes ?? []).filter((h) => !skip.has(h.path))
  const have = new Set(picked.map((h) => h.file.id))
  const broken = picked.flatMap((h) => h.file.nodes.filter((n) => n.subprocess && !have.has(n.subprocess.process)).map((n) => `“${n.label}” in ${h.file.name ?? h.file.id} opens a process that is not included`))
  const make = () => {
    try {
      const bundle = makeBundle(picked.map((h) => h.file), { title, from, note })
      const html = buildReviewHtml(bundle)
      if (from.trim() && from.trim() !== settings.author) set({ author: from.trim() })
      download(`${slug(title, 'review')}-${new Date().toLocaleDateString('sv-SE')}.html`, html, 'text/html')
      kit.toast(`Made a review copy with ${plural(picked.length, 'process')}. Send it as a link, or zipped if your email blocks .html files.`, 'success')
      props.onClose()
    } catch (e) {
      kit.toast((e as Error).message, 'error')
    }
  }
  return (
    <Dialog
      title="Export for review"
      size="large"
      onClose={props.onClose}
      footer={<><button className="btn" onClick={props.onClose}>Cancel</button><button className="btn primary" disabled={!picked.length} onClick={make}>Make the review copy</button></>}
    >
      <p>A single page your reviewer opens by double-clicking it. They can look at the diagrams and leave comments, but cannot change the processes. They send you back a small comments file.</p>
      <label className="field"><span>Title</span><input value={title} onChange={(e) => setTitle(e.target.value)} /></label>
      <div className="row2">
        <label className="field"><span>From (shown to the reviewer)</span><input value={from} onChange={(e) => setFrom(e.target.value)} placeholder="Your name" /></label>
      </div>
      <label className="field"><span>A note for the reviewer (optional)</span><textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Please tell me what is missing or wrong, especially who is Accountable." /></label>
      <fieldset>
        <legend>Processes to include</legend>
        {!homes && <p className="hint">Looking through your processes…</p>}
        {homes?.length === 0 && <p className="hint">There are no saved processes to send.</p>}
        {homes?.map((h) => (
          <label className="inline" key={h.path}>
            <input type="checkbox" checked={!skip.has(h.path)} onChange={() => setSkip((s) => { const n = new Set(s); n.has(h.path) ? n.delete(h.path) : n.add(h.path); return n })} />
            {' '}{h.file.name ?? h.file.id}{h.path === props.current ? ' (open now)' : ''}
          </label>
        ))}
        <p className="hint">Comments you already have on these are left out of the copy.</p>
        {broken.length > 0 && <p className="problem" role="note">{broken.slice(0, 3).join('; ')}{broken.length > 3 ? ` and ${broken.length - 3} more` : ''}. Tick those processes too, or the link will be greyed out for the reviewer.</p>}
      </fieldset>
    </Dialog>
  )
}

// ---- the reviewer's side ----

const saveKey = (id: string) => `review.${id}`

type DetailTab = 'step' | 'raci' | 'records'
type About = 'raci' | 'record' | undefined

const aboutText = (a: About) => (a === 'raci' ? ' (RACI)' : a === 'record' ? ' (record)' : '')

function ReviewShell({ bundle }: { bundle: ReviewBundle }) {
  const kit = useKit()
  const { settings, set } = useSettings()
  const wide = useWide(860)
  const [files, setFiles] = useState<ProcessFile[]>(() => {
    try {
      const kept = JSON.parse(window.localStorage.getItem(saveKey(bundle.id)) ?? 'null') as ProcessFile[] | null
      if (kept && kept.length === bundle.processes.length) return kept
    } catch { /* start fresh */ }
    return bundle.processes
  })
  const [at, setAt] = useState(0)
  const [selection, setSelection] = useState<Selection>(null)
  const [about, setAbout] = useState<About>()
  const [tab, setTab] = useState<DetailTab>('step')
  const [note, setNote] = useState(!!bundle.note)
  const [trail, setTrail] = useState<number[]>([])
  const width0 = window.innerWidth
  const [open, setOpen] = useState({ nav: width0 > 860, detail: width0 > 860, comments: width0 > 1180 })
  const [w, setW] = useState({ nav: 230, detail: 400, comments: 340 })
  const file = files[at] ?? files[0]
  const first = useRef(true)
  const processNames = useMemo(() => new Map(files.map((f) => [f.id, f.name ?? f.id])), [files])
  const tree = useMemo(() => outline(files), [files])
  const rows = useMemo(() => registerOf(files.map((f) => ({ file: f }))), [files])
  // picking a RACI row or a record is for commenting on it, so the Comments panel has to be there
  useEffect(() => {
    if (about) setOpen((o) => (o.comments ? o : { ...o, comments: true, ...(wide ? {} : { detail: false }) }))
  }, [about, selection, wide])
  const toggle = (k: 'nav' | 'detail' | 'comments') => setOpen((o) => ({ ...o, [k]: !o[k] }))

  // a reviewer's comments are kept in their browser as they go, so closing the tab loses nothing
  useEffect(() => {
    if (first.current) return void (first.current = false)
    try { window.localStorage.setItem(saveKey(bundle.id), JSON.stringify(files)) } catch { /* private mode: they last until the tab closes */ }
  }, [files, bundle.id])
  useEffect(() => { document.title = `${bundle.title} · Props Studio review` }, [bundle.title])

  const roleNames = useMemo(() => new Map(file.roles.map((r) => [r.id, r.name])), [file])
  const mine = settings.author?.trim() ? collectReview(settings.author.trim(), files).length : 0
  const edit = (fn: (f: ProcessFile) => ProcessFile) => setFiles((all) => all.map((f, i) => (i === at ? fn(f) : f)))

  // what a click on a step means depends on which tab is showing
  const aboutFor = (t: DetailTab, sel: Selection, f: ProcessFile = file): About => {
    if (sel?.kind !== 'step') return undefined
    if (t === 'raci') return 'raci'
    if (t === 'records' && f.nodes.find((n) => n.id === sel.id)?.type === 'document') return 'record'
    return undefined
  }
  const choose = (sel: Selection) => { setSelection(sel); setAbout(aboutFor(tab, sel)) }
  // panels grow to fit what they show, never shrink what the reviewer has dragged
  const fit = (t: DetailTab) => {
    const want = t === 'records' ? 760 : t === 'raci' ? Math.min(760, Math.max(420, 200 + file.roles.length * 72)) : 0
    // leave the diagram at least 340px, counting the panels that are open beside it
    const room = window.innerWidth - (open.nav && files.length > 1 ? w.nav : 34) - (open.comments ? w.comments : 34) - 340
    setW((x) => ({ ...x, detail: Math.max(x.detail, Math.min(want, Math.max(400, room))) }))
  }
  const showTab = (t: DetailTab) => {
    setTab(t)
    setAbout(aboutFor(t, selection))
    setOpen((o) => ({ ...o, detail: true }))
    fit(t)
  }
  // go to a process, perhaps to one step in it, and remember where we came from
  const jump = (index: number, target?: Target, a?: About) => {
    if (index < 0 || index >= files.length) return
    if (index !== at) setTrail((x) => [...x, at])
    setAt(index)
    setSelection(target && target.kind !== 'process' ? { kind: target.kind, id: target.id } : null)
    setAbout(target && target.kind === 'step' ? a : undefined)
    if (a) { setTab(a === 'raci' ? 'raci' : 'records'); setOpen((o) => ({ ...o, detail: true })) }
    if (!wide) setOpen((o) => ({ ...o, nav: false }))
  }
  const goTo = (id: string, stepId?: string, a?: About) => jump(files.findIndex((f) => f.id === id), stepId ? { kind: 'step', id: stepId } : undefined, a)
  const back = () => {
    const prev = trail[trail.length - 1]
    if (prev === undefined) return
    setTrail((x) => x.slice(0, -1))
    setAt(prev)
    setSelection(null)
    setAbout(undefined)
  }

  const send = async () => {
    let who = settings.author?.trim()
    if (!who) {
      const name = await kit.prompt({ title: 'Your name', label: 'Name shown on your comments', ok: 'Continue', validate: (v) => (v.trim() ? undefined : 'Enter a name') })
      if (name === null) return
      who = name.trim()
      set({ author: who })
    }
    const items = collectReview(who, files)
    if (!items.length) return void kit.toast('You have not written any comments yet.', 'info')
    const name = `${slug(who, 'reviewer')}.comments.json`
    download(name, JSON.stringify(buildReviewFile(who, items), null, 2) + '\n', 'application/json')
    kit.toast(`Saved ${name} (${plural(items.length, 'comment')}). Attach it to a reply to ${bundle.from || 'the person who sent you this'}.`, 'success')
  }

  const step = selection?.kind === 'step' ? file.nodes.find((n) => n.id === selection.id) : undefined
  const link = selection?.kind === 'link' ? file.edges.find((e) => e.id === selection.id) : undefined
  const stepName = (id: string) => file.nodes.find((n) => n.id === id)?.label || id
  const laneName = file.lanes?.find((l) => l.id === step?.lane)?.name
  const target: Target = step ? { kind: 'step', id: step.id } : link ? { kind: 'link', id: link.id } : { kind: 'process' }
  const targetLabel = step ? `“${step.label || 'Untitled step'}”${aboutText(about)}` : link ? `the link ${stepName(link.source)} → ${stepName(link.target)}` : 'the whole process'
  const totalComments = files.reduce((n, f) => n + totalOpen(f), 0)

  // how many open comments each RACI row and each record has
  const aboutCounts = (kind: 'raci' | 'record') => {
    const m = new Map<string, number>()
    for (const f of files) for (const n of f.nodes) {
      const c = (n.comments ?? []).filter((x) => !x.resolved && x.about === kind).length
      if (c) m.set(kind === 'raci' ? n.id : `${f.id}:${n.id}`, c)
    }
    return m
  }
  const raciCounts = useMemo(() => {
    const m = new Map<string, number>()
    for (const n of file.nodes) { const c = (n.comments ?? []).filter((x) => !x.resolved && x.about === 'raci').length; if (c) m.set(n.id, c) }
    return m
  }, [file])
  const recordCounts = useMemo(() => aboutCounts('record'), [files]) // eslint-disable-line react-hooks/exhaustive-deps

  const tabs: [DetailTab, string][] = [['step', 'Step'], ['raci', 'RACI'], ['records', `Records${rows.length ? ` (${rows.length})` : ''}`]]

  return (
    <div className="review-app">
      <header className="bar">
        <b className="review-title">{bundle.title}</b>
        <span className="review-current">{file.name ?? file.id}</span>
        {trail.length > 0 && <button className="btn" onClick={back}>← Back to {files[trail[trail.length - 1]]?.name ?? 'previous'}</button>}
        <span className="spacer" />
        <button className="btn primary" onClick={() => void send()}><Icon name="download" size={16} /> Send my comments{mine ? ` (${mine})` : ''}</button>
      </header>
      {note && (
        <div className="review-note" role="note">
          <span>{bundle.from ? <b>{bundle.from}: </b> : null}{bundle.note}</span>
          <button className="icon-btn small" aria-label="Dismiss" onClick={() => setNote(false)}><Icon name="close" size={14} /></button>
        </div>
      )}
      <div className="review-main">
        {files.length > 1 && (
          <Dock title="Processes" side="left" open={open.nav} onToggle={() => toggle('nav')} width={w.nav} onWidth={(n) => setW((x) => ({ ...x, nav: n }))} overlay={!wide}>
            <nav className="review-nav" aria-label="Processes">
              {tree.map(({ index, depth }) => {
                const f = files[index]
                const n = totalOpen(f)
                return (
                  <button key={f.id} className={`nav-item${index === at ? ' current' : ''}`} style={{ paddingLeft: 10 + depth * 16 }} aria-current={index === at ? 'page' : undefined} onClick={() => jump(index)}>
                    <span>{f.name ?? f.id}</span>
                    {n > 0 && <i className="count" title="Your open comments">{n}</i>}
                  </button>
                )
              })}
            </nav>
          </Dock>
        )}
        <div className="review-canvas">
          <Canvas
            ref={undefined}
            file={file}
            docKey={`${file.id}`}
            selection={selection}
            group={[]}
            issues={NO_ISSUES}
            roleNames={roleNames}
            settings={SETTINGS}
            wide={wide}
            readOnly
            processNames={processNames}
            onOpenProcess={(id) => goTo(id)}
            onSelect={choose}
            onToggle={NOOP}
            onGroup={NOOP}
            onMove={NOOP}
            onMoveMany={NOOP}
            onContext={NOOP}
            onConnect={NOOP}
            onCreate={NOOP}
            onAddAfter={NOOP}
            onEditRequest={NOOP}
            onLegend={NOOP}
            onEditLegend={NOOP}
            onReshape={NOOP}
            onRewire={NOOP}
          />
        </div>
        <Dock title="Details" side="right" open={open.detail} onToggle={() => toggle('detail')} width={w.detail} onWidth={(n) => setW((x) => ({ ...x, detail: n }))} overlay={!wide}>
          <div className="dock-tabs" role="tablist">
            {tabs.map(([id, label]) => <button key={id} role="tab" aria-selected={tab === id} onClick={() => showTab(id)}>{label}</button>)}
          </div>
          <div className="dock-pad">
            {tab === 'step' && (
              <>
                {!step && !link && (
                  <div className="empty">
                    <p><b>Click a step or a link to see it here.</b></p>
                    <p className="hint">{file.description ?? 'You can look but not change anything. Your comments are saved in this browser as you write them. When you are done, press “Send my comments” and attach the file it saves.'}</p>
                  </div>
                )}
                {step && (
                  <StepFacts file={file} step={step} roleNames={roleNames} processNames={processNames} onPickStep={(id) => choose({ kind: 'step', id })} onOpenProcess={(id) => goTo(id)} />
                )}
                {link && (
                  <div className="editor" aria-label="Link">
                    <h3>{stepName(link.source)} → {stepName(link.target)}</h3>
                    {(link.label || link.condition) && <p className="muted">{[link.label, link.condition].filter(Boolean).join(' · ')}</p>}
                  </div>
                )}
              </>
            )}
            {tab === 'raci' && (
              <>
                <p className="hint">Who does what on each step in {file.name ?? file.id}. Click a row to comment on it.</p>
                <RaciTable file={file} picked={about === 'raci' ? step?.id : undefined} counts={raciCounts} onPick={(id) => (setSelection({ kind: 'step', id }), setAbout('raci'))} />
              </>
            )}
            {tab === 'records' && (
              <>
                <p className="hint">Every document in this review. Click one to see it and comment on its record.</p>
                {rows.length === 0 ? <p>No document blocks in this review.</p> : <RegisterTable rows={rows} picked={about === 'record' && step ? { process: file.id, step: step.id } : undefined} counts={recordCounts} onOpen={(r: RegisterRow) => goTo(r.process, r.step, 'record')} />}
              </>
            )}
          </div>
        </Dock>
        <Dock title="Comments" side="right" open={open.comments} onToggle={() => toggle('comments')} width={w.comments} onWidth={(n) => setW((x) => ({ ...x, comments: n }))} overlay={!wide} badge={totalComments}>
          <div className="dock-pad">
            <CommentThread file={file} target={target} about={about} list={[]} onEdit={edit} heading={`Comment on ${targetLabel}`} reviewer />
            {selection && <button className="link" onClick={() => choose(null)}>Comment on the whole process instead</button>}
            <CommentList files={files} at={at} target={target} about={about} onGo={(i, t, a) => jump(i, t, a)} />
          </div>
        </Dock>
      </div>
    </div>
  )
}

/** The page that opens when the processes are baked in; null when this is the ordinary app. */
export function ReviewApp() {
  const data = document.getElementById('review-data')?.textContent?.trim()
  if (!data) return null
  let bundle: ReviewBundle
  try {
    bundle = parseBundle(data)
  } catch (e) {
    return <p className="problem" role="alert" style={{ margin: 24 }}>{(e as Error).message}</p>
  }
  return (
    <SettingsProvider>
      <KitProvider>
        <ReactFlowProvider>
          <ReviewShell bundle={bundle} />
        </ReactFlowProvider>
      </KitProvider>
    </SettingsProvider>
  )
}

export const hasReviewData = () => !!document.getElementById('review-data')?.textContent?.trim()
