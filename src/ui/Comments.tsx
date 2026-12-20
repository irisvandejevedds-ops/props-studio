// Comments from editors and reviewers: on a step or link, all together in a list, and coming back from someone else.
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  addComment, allComments, applyImport, isReviewText, makeComment, parseReview, planImport, removeComment, resolveComment,
  type Found, type PlanItem, type ReviewFile, type Target,
} from '../comments'
import { useSettings } from '../settings'
import type { Comment, ProcessFile } from '../types'
import { Icon } from './icons'
import { Dialog, plural, useKit } from './kit'

type Edit = (fn: (f: ProcessFile) => ProcessFile, key?: string) => void

export const when = (iso: string) => {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
}

/** The name on a new comment: asked once, then remembered. */
function useAuthor() {
  const { settings, set } = useSettings()
  const kit = useKit()
  return async (): Promise<string | null> => {
    if (settings.author?.trim()) return settings.author.trim()
    const name = await kit.prompt({ title: 'Your name', label: 'Name shown on your comments', ok: 'Continue', hint: 'Asked once. It is kept in this browser.', validate: (v) => (v.trim() ? undefined : 'Enter a name') })
    if (name === null) return null
    set({ author: name.trim() })
    return name.trim()
  }
}

function CommentRow(props: { c: Comment; reviewer?: boolean; onResolve(r: boolean): void; onDelete(): void }) {
  const { c } = props
  return (
    <li className={`comment${c.resolved ? ' resolved' : ''}`}>
      <div className="comment-head">
        <b>{c.author || 'Someone'}</b>
        <span className="muted">{when(c.at)}</span>
        {c.about && <span className="about-tag">{c.about === 'raci' ? 'RACI' : 'Record'}</span>}
        <span className="spacer" />
        {!props.reviewer && <button className="link" onClick={() => props.onResolve(!c.resolved)}>{c.resolved ? 'Reopen' : 'Resolve'}</button>}
        <button className="icon-btn small danger" aria-label="Delete this comment" title="Delete this comment" onClick={props.onDelete}><Icon name="close" size={14} /></button>
      </div>
      <p>{c.text}</p>
    </li>
  )
}

/** The comments on one step, link or the whole process, with a box to add one. */
export function CommentThread(props: { file: ProcessFile; target: Target; list: Comment[]; onEdit: Edit; heading?: string; reviewer?: boolean; about?: 'raci' | 'record' }) {
  const { target, list } = props
  const author = useAuthor()
  const [text, setText] = useState('')
  const open = list.filter((c) => !c.resolved).length
  const post = async () => {
    if (!text.trim()) return
    const who = await author()
    if (!who) return
    const c = { ...makeComment(who, text), ...(props.about ? { about: props.about } : {}) }
    props.onEdit((f) => addComment(f, target, c))
    setText('')
  }
  return (
    <fieldset className="comments">
      <legend>{props.heading ?? 'Comments'}{open > 0 && <span className="count bad">{open}</span>}</legend>
      {list.length > 0 && (
        <ul className="comment-list">
          {list.map((c) => <CommentRow key={c.id} c={c} reviewer={props.reviewer} onResolve={(r) => props.onEdit((f) => resolveComment(f, target, c.id, r))} onDelete={() => props.onEdit((f) => removeComment(f, target, c.id))} />)}
        </ul>
      )}
      <label className="field">
        <span className="sr-only">Add a comment</span>
        <textarea rows={2} placeholder="Add a comment" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) (e.preventDefault(), void post()) }} />
      </label>
      <div className="row-actions"><button className="btn small" disabled={!text.trim()} onClick={() => void post()}><Icon name="comment" size={14} /> Add comment</button></div>
    </fieldset>
  )
}

/** Every comment in the process, so they can be worked down one by one. */
/** What the Comments panel holds in the studio: add a comment on whatever is picked, then every comment. */
export function StudioComments(props: {
  procs: { path: string; file: ProcessFile }[]
  at: number
  target: Target
  about: About
  label: string
  picked: boolean
  onClearPick(): void
  onPatch(processIndex: number, fn: (f: ProcessFile) => ProcessFile): void
  onGo(processIndex: number, target: Target, about: About): void
  onImport(): void
}) {
  const file = props.procs[props.at]?.file
  if (!file) return <div className="dock-pad"><p className="hint">Open a process to comment on it.</p></div>
  return (
    <div className="dock-pad">
      <div className="json-tools"><button className="btn small" onClick={props.onImport}><Icon name="upload" size={14} /> Import comments</button></div>
      <CommentThread file={file} target={props.target} about={props.about} list={[]} onEdit={(fn) => props.onPatch(props.at, fn)} heading={`Comment on ${props.label}`} />
      {props.picked && <button className="link" onClick={props.onClearPick}>Comment on the whole process instead</button>}
      <CommentList
        files={props.procs.map((p) => p.file)}
        at={props.at}
        target={props.target}
        about={props.about}
        onGo={props.onGo}
        actions={{ resolve: (i, t, id, r) => props.onPatch(i, (f) => resolveComment(f, t, id, r)), remove: (i, t, id) => props.onPatch(i, (f) => removeComment(f, t, id)) }}
      />
    </div>
  )
}

export function CommentsPanel(props: { file: ProcessFile; onEdit: Edit; onPick(t: Target): void; onImport(): void }) {
  const { file } = props
  const [showDone, setShowDone] = useState(false)
  const all = useMemo(() => allComments(file), [file])
  const shown = all.filter((x) => showDone || !x.comment.resolved)
  const done = all.length - all.filter((x) => !x.comment.resolved).length
  const groups = new Map<string, { head: Found; rows: Found[] }>()
  for (const x of shown) {
    const k = x.target.kind === 'process' ? 'process' : `${x.target.kind}:${x.target.id}`
    const g = groups.get(k) ?? { head: x, rows: [] }
    g.rows.push(x)
    groups.set(k, g)
  }
  return (
    <div className="comments-panel">
      <div className="json-tools">
        <button className="btn small" onClick={props.onImport}><Icon name="upload" size={14} /> Import comments</button>
        {done > 0 && <label className="inline"><input type="checkbox" checked={showDone} onChange={(e) => setShowDone(e.target.checked)} /> Show {plural(done, 'resolved comment')}</label>}
      </div>
      {groups.size === 0 && (
        <div className="all-good">
          <Icon name="comment" size={22} />
          <p><b>{all.length ? 'Every comment is resolved.' : 'No comments yet.'}</b></p>
          <p className="hint">Comments from reviewers appear here after you import their file. Select a step to add your own.</p>
        </div>
      )}
      {[...groups.values()].map(({ head, rows }) => (
        <section key={head.target.kind === 'process' ? 'process' : `${head.target.kind}:${head.target.id}`}>
          <h3>
            <button className="link" onClick={() => props.onPick(head.target)} title={head.target.kind === 'process' ? 'The whole process' : 'Go to it'}>
              {head.target.kind === 'process' ? 'The whole process' : head.label}
            </button>
            {head.target.kind === 'link' && <span className="muted"> link</span>}
          </h3>
          <ul className="comment-list">
            {rows.map(({ target, comment: c }) => <CommentRow key={c.id} c={c} onResolve={(r) => props.onEdit((f) => resolveComment(f, target, c.id, r))} onDelete={() => props.onEdit((f) => removeComment(f, target, c.id))} />)}
          </ul>
        </section>
      ))}
      <CommentThread file={file} target={{ kind: 'process' }} list={[]} onEdit={props.onEdit} heading="Comment on the whole process" />
    </div>
  )
}

// ---- importing what someone sent back ----

export interface Home { path: string; file: ProcessFile }

export function ReviewImportDialog(props: {
  file?: File
  text?: string
  /** every process in the workspace, as it is now */
  load(): Promise<Home[]>
  /** adds comments to one process; resolves false when it could not */
  apply(path: string, items: PlanItem[]): Promise<boolean>
  onClose(): void
}) {
  const kit = useKit()
  const [text, setText] = useState(props.text ?? '')
  const [homes, setHomes] = useState<Home[]>()
  const [skip, setSkip] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const picker = useRef<HTMLInputElement>(null)

  useEffect(() => {
    void props.load().then(setHomes).catch(() => setHomes([]))
    if (props.file) void props.file.text().then(setText)
    // loaded once, when the dialog opens
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const parsed = useMemo<{ review?: ReviewFile; error?: string }>(() => {
    if (!text.trim()) return {}
    if (!isReviewText(text)) return { error: 'This is not a comments file. A comments file ends in .comments.json and comes from a reviewer.' }
    try {
      return { review: parseReview(text) }
    } catch (e) {
      return { error: (e as Error).message }
    }
  }, [text])
  const plan = useMemo(() => (parsed.review && homes ? planImport(parsed.review, homes) : []), [parsed.review, homes])
  const chosen = plan.filter((p) => (p.state === 'new' || p.state === 'orphan') && !skip.has(p.key))
  const toggle = (k: string) => setSkip((s) => { const n = new Set(s); n.has(k) ? n.delete(k) : n.add(k); return n })

  const go = async () => {
    setBusy(true)
    const byPath = new Map<string, PlanItem[]>()
    for (const p of chosen) byPath.set(p.path!, [...(byPath.get(p.path!) ?? []), p])
    let added = 0
    for (const [path, items] of byPath) if (await props.apply(path, items)) added += items.length
    setBusy(false)
    kit.toast(`Added ${plural(added, 'comment')}. Open the Comments tab to work through them.`, added ? 'success' : 'error')
    if (added) props.onClose()
  }

  const stateNote = (p: PlanItem) =>
    p.state === 'already' ? 'Already imported'
    : p.state === 'no-process' ? `No process “${p.item.processName ?? p.item.process}” in this workspace`
    : p.state === 'orphan' ? 'That step is gone, so this goes on the whole process'
    : p.nowLabel ? `The step is now called “${p.nowLabel}”` : ''

  return (
    <Dialog
      title="Import comments"
      size="large"
      onClose={props.onClose}
      footer={<><button className="btn" onClick={props.onClose}>Cancel</button><button className="btn primary" disabled={!chosen.length || busy} onClick={() => void go()}>{chosen.length ? `Add ${plural(chosen.length, 'comment')}` : 'Add comments'}</button></>}
    >
      {!parsed.review && (
        <p>Choose the comments file a reviewer sent back (it ends in <code>.comments.json</code>), or drop it on this window.{' '}
          <button className="link" onClick={() => picker.current?.click()}>Choose a file</button>
          <input ref={picker} type="file" hidden aria-label="Choose a comments file" accept=".json,application/json" onChange={(e) => { void e.target.files?.[0]?.text().then(setText); e.target.value = '' }} />
        </p>
      )}
      {parsed.error && <p className="problem" role="alert">{parsed.error}</p>}
      {parsed.review && !homes && <p className="hint">Looking through your processes…</p>}
      {parsed.review && homes && (
        <>
          <p><b>{parsed.review.author || 'A reviewer'}</b> sent {plural(plan.length, 'comment')}{parsed.review.created ? ` on ${when(parsed.review.created)}` : ''}. Untick any you do not want.</p>
          <ul className="comment-list plan">
            {plan.map((p) => {
              const can = p.state === 'new' || p.state === 'orphan'
              const note = stateNote(p)
              return (
                <li key={p.key} className={`comment${can ? '' : ' resolved'}`}>
                  <label className="plan-row">
                    <input type="checkbox" disabled={!can} checked={can && !skip.has(p.key)} onChange={() => toggle(p.key)} />
                    <span>
                      <span className="muted">{p.item.processName ?? p.item.process} · {p.item.step ? (p.item.label || p.item.step) : p.item.link ? `link ${p.item.label ?? ''}` : 'the whole process'}{p.item.comment.about === 'raci' ? ' (RACI)' : p.item.comment.about === 'record' ? ' (record)' : ''}</span>
                      <span className="plan-text">{p.item.comment.text}</span>
                      {note && <span className="hint">{note}</span>}
                    </span>
                  </label>
                </li>
              )
            })}
          </ul>
        </>
      )}
    </Dialog>
  )
}

// ---- the list of all comments, for the review copy and for the studio ----

export type About = 'raci' | 'record' | undefined
export const sameTarget = (a: Target, b: Target) => a.kind === b.kind && (a.kind === 'process' || (b.kind !== 'process' && a.id === b.id))

export interface CommentActions {
  resolve(processIndex: number, target: Target, id: string, resolved: boolean): void
  remove(processIndex: number, target: Target, id: string): void
}

/** Every comment, for this process or for all of them. The one for the selected thing is marked. With actions, comments can be resolved and deleted. */
export function CommentList(props: { files: ProcessFile[]; at: number; target: Target; about: About; onGo(processIndex: number, target: Target, about: About): void; actions?: CommentActions }) {
  const [scope, setScope] = useState<'this' | 'all'>('this')
  const [showDone, setShowDone] = useState(false)
  const all = props.files.flatMap((f, i) => (scope === 'this' && i !== props.at ? [] : allComments(f).map((x) => ({ ...x, i, process: f.name ?? f.id }))))
  const done = all.filter((r) => r.comment.resolved).length
  const rows = props.actions && !showDone ? all.filter((r) => !r.comment.resolved) : all
  const picked = (r: (typeof rows)[number]) => r.i === props.at && sameTarget(r.target, props.target) && r.comment.about === props.about
  const mark = useRef<HTMLLIElement>(null)
  useEffect(() => { mark.current?.scrollIntoView({ block: 'nearest' }) }, [props.target, props.about, props.at, scope])
  return (
    <section className="review-comments" aria-label="All comments">
      <span className="seg" role="group" aria-label="Which comments">
        <button aria-pressed={scope === 'this'} onClick={() => setScope('this')}>Just this process</button>
        <button aria-pressed={scope === 'all'} onClick={() => setScope('all')}>All comments</button>
      </span>
      {props.actions && done > 0 && <label className="inline"><input type="checkbox" checked={showDone} onChange={(e) => setShowDone(e.target.checked)} /> Show {plural(done, 'resolved comment')}</label>}
      {rows.length === 0 && <p className="hint">{scope === 'this' ? 'No comments on this process yet.' : 'No comments yet.'}</p>}
      <ul className="comment-list">
        {rows.map((r) => {
          const hit = picked(r)
          return (
            <li key={`${r.i}:${r.comment.id}`} ref={hit ? mark : undefined} className={`comment${r.comment.resolved ? ' resolved' : ''}${hit ? ' picked' : ''}`}>
              <div className="comment-head">
                <b>{r.comment.author || 'Someone'}</b>
                <span className="muted">{when(r.comment.at)}</span>
                {r.comment.about && <span className="about-tag">{r.comment.about === 'raci' ? 'RACI' : 'Record'}</span>}
                <span className="spacer" />
                {props.actions && <button className="link" onClick={() => props.actions!.resolve(r.i, r.target, r.comment.id, !r.comment.resolved)}>{r.comment.resolved ? 'Reopen' : 'Resolve'}</button>}
                {props.actions && <button className="icon-btn small danger" aria-label="Delete this comment" title="Delete this comment" onClick={() => props.actions!.remove(r.i, r.target, r.comment.id)}><Icon name="close" size={14} /></button>}
              </div>
              <p>{r.comment.text}</p>
              <button className="link" onClick={() => props.onGo(r.i, r.target, r.comment.about)}>{scope === 'all' ? `${r.process} · ` : ''}{r.target.kind === 'process' ? 'Whole process' : r.label}</button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
