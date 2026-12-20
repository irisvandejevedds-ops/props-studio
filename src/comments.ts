// Review comments: adding them to a process, and the small file that carries them between people.
import type { Comment, ProcessFile } from './types'

/** What a comment is on. */
export type Target = { kind: 'process' } | { kind: 'step'; id: string } | { kind: 'link'; id: string }

const same = (a: Target, b: Target) => a.kind === b.kind && (a.kind === 'process' || a.id === (b as { id: string }).id)

export function commentsOf(file: ProcessFile, t: Target): Comment[] {
  if (t.kind === 'process') return file.comments ?? []
  if (t.kind === 'step') return file.nodes.find((n) => n.id === t.id)?.comments ?? []
  return file.edges.find((e) => e.id === t.id)?.comments ?? []
}

/** The file with the comments of one target replaced. An empty list removes the field. */
function withComments(file: ProcessFile, t: Target, next: Comment[]): ProcessFile {
  const list = next.length ? next : undefined
  const put = <T extends { comments?: Comment[] }>(x: T): T => {
    const { comments: _drop, ...rest } = x
    return (list ? { ...rest, comments: list } : rest) as T
  }
  if (t.kind === 'process') return put(file)
  if (t.kind === 'step') return { ...file, nodes: file.nodes.map((n) => (n.id === t.id ? put(n) : n)) }
  return { ...file, edges: file.edges.map((e) => (e.id === t.id ? put(e) : e)) }
}

export function newCommentId(): string {
  const bytes = new Uint8Array(6)
  crypto.getRandomValues(bytes)
  return 'c-' + Array.from(bytes, (b) => b.toString(36).padStart(2, '0')).join('').slice(0, 9)
}

export function makeComment(author: string, text: string, now = new Date()): Comment {
  return { id: newCommentId(), author: author.trim(), at: now.toISOString(), text: text.trim() }
}

export const addComment = (file: ProcessFile, t: Target, c: Comment) => withComments(file, t, [...commentsOf(file, t), c])
export const removeComment = (file: ProcessFile, t: Target, id: string) => withComments(file, t, commentsOf(file, t).filter((c) => c.id !== id))
export function resolveComment(file: ProcessFile, t: Target, id: string, resolved: boolean) {
  return withComments(file, t, commentsOf(file, t).map((c) => {
    if (c.id !== id) return c
    const { resolved: _old, ...rest } = c
    return resolved ? { ...rest, resolved: true } : rest
  }))
}

export interface Found { target: Target; label: string; comment: Comment }

/** Every comment in the process in reading order: the whole process, then each step, then each link. */
export function allComments(file: ProcessFile): Found[] {
  const stepLabel = (id: string) => file.nodes.find((n) => n.id === id)?.label || id
  return [
    ...(file.comments ?? []).map((comment) => ({ target: { kind: 'process' } as Target, label: file.name ?? file.id, comment })),
    ...file.nodes.flatMap((n) => (n.comments ?? []).map((comment) => ({ target: { kind: 'step', id: n.id } as Target, label: n.label || n.id, comment }))),
    ...file.edges.flatMap((e) => (e.comments ?? []).map((comment) => ({ target: { kind: 'link', id: e.id } as Target, label: `${stepLabel(e.source)} → ${stepLabel(e.target)}`, comment }))),
  ]
}

export const openCount = (c?: Comment[]) => (c ?? []).filter((x) => !x.resolved).length
export const totalOpen = (file: ProcessFile) => allComments(file).filter((f) => !f.comment.resolved).length

// ---- the file that comes back ----

export const COMMENTS_KIND = 'props-studio/comments'

/** One comment in a returned file, with where it belongs and what that looked like when it was written. */
export interface ReviewItem {
  process: string
  processName?: string
  /** the step or link it is on; neither means the whole process */
  step?: string
  link?: string
  /** the name of the step, or "From → To" for a link, as the reviewer saw it */
  label?: string
  comment: Comment
}

export interface ReviewFile { kind: typeof COMMENTS_KIND; version: 1; author: string; created: string; items: ReviewItem[] }

export function buildReviewFile(author: string, items: ReviewItem[], now = new Date()): ReviewFile {
  return { kind: COMMENTS_KIND, version: 1, author, created: now.toISOString(), items }
}

/** Comments a person wrote in these processes, ready to send back. */
export function collectReview(author: string, files: ProcessFile[]): ReviewItem[] {
  return files.flatMap((f) => allComments(f)
    .filter((x) => x.comment.author === author)
    .map((x): ReviewItem => ({
      process: f.id,
      processName: f.name,
      ...(x.target.kind === 'step' ? { step: x.target.id } : x.target.kind === 'link' ? { link: x.target.id } : {}),
      label: x.label,
      comment: x.comment,
    })))
}

export const isReviewText = (text: string) => /"kind"\s*:\s*"props-studio\/comments"/.test(text.slice(0, 2000))

export function parseReview(text: string): ReviewFile {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    throw new Error('Not valid JSON')
  }
  const d = data as Partial<ReviewFile> | null
  if (!d || typeof d !== 'object' || d.kind !== COMMENTS_KIND) throw new Error('This is not a Props Studio comments file')
  if (d.version !== 1) throw new Error(`This comments file is version ${String(d.version)}, which this app cannot read`)
  if (!Array.isArray(d.items)) throw new Error('The comments file has no list of comments')
  const items: ReviewItem[] = []
  for (const raw of d.items as unknown[]) {
    const i = raw as Partial<ReviewItem> | null
    const c = i?.comment as Partial<Comment> | undefined
    if (!i || typeof i.process !== 'string' || !c || typeof c.id !== 'string' || typeof c.text !== 'string' || !c.text.trim()) continue
    items.push({
      process: i.process,
      processName: typeof i.processName === 'string' ? i.processName : undefined,
      ...(typeof i.step === 'string' ? { step: i.step } : typeof i.link === 'string' ? { link: i.link } : {}),
      label: typeof i.label === 'string' ? i.label : undefined,
      comment: { id: c.id, author: typeof c.author === 'string' && c.author ? c.author : String(d.author || 'Reviewer'), at: typeof c.at === 'string' ? c.at : String(d.created ?? ''), text: c.text.trim(), ...(c.about === 'raci' || c.about === 'record' ? { about: c.about } : {}) },
    })
  }
  return { kind: COMMENTS_KIND, version: 1, author: String(d.author ?? ''), created: String(d.created ?? ''), items }
}

// ---- bringing them in ----

/** new: ready to add. orphan: its step or link is gone, so it is added to the whole process. */
export type PlanState = 'new' | 'orphan' | 'already' | 'no-process'

export interface PlanItem {
  key: string
  item: ReviewItem
  state: PlanState
  /** the file in the workspace it would go to */
  path?: string
  /** where it will be added */
  target?: Target
  /** the name of that step now, when it differs from what the reviewer saw */
  nowLabel?: string
}

export function planImport(review: ReviewFile, processes: { path: string; file: ProcessFile }[]): PlanItem[] {
  return review.items.map((item, n) => {
    const key = `${n}`
    const home = processes.find((p) => p.file.id === item.process)
    if (!home) return { key, item, state: 'no-process' as const }
    const f = home.file
    const want: Target = item.step ? { kind: 'step', id: item.step } : item.link ? { kind: 'link', id: item.link } : { kind: 'process' }
    const exists = want.kind === 'process' || (want.kind === 'step' ? f.nodes.some((s) => s.id === want.id) : f.edges.some((e) => e.id === want.id))
    const target: Target = exists ? want : { kind: 'process' }
    const dupe = commentsOf(f, target).some((c) => c.id === item.comment.id)
    const nowLabel = want.kind === 'step' && exists ? f.nodes.find((s) => s.id === want.id)?.label : undefined
    return {
      key, item, path: home.path, target,
      state: dupe ? 'already' as const : exists ? 'new' as const : 'orphan' as const,
      nowLabel: nowLabel && item.label && nowLabel !== item.label ? nowLabel : undefined,
    }
  })
}

/** Adds the chosen comments to one process. A comment whose step is gone gets the name of that step in front of it. */
export function applyImport(file: ProcessFile, picked: PlanItem[]): ProcessFile {
  let out = file
  for (const p of picked) {
    if (!p.target || p.state === 'already' || p.state === 'no-process') continue
    if (commentsOf(out, p.target).some((c) => c.id === p.item.comment.id)) continue
    // a comment about a step's RACI or record only means that while the step is there
    const { about: _about, ...plain } = p.item.comment
    const c = p.state === 'orphan' ? { ...plain, text: p.item.label ? `(On “${p.item.label}”, which is no longer here.) ${p.item.comment.text}` : plain.text } : p.item.comment
    out = addComment(out, p.target, c)
  }
  return out
}

export { same as sameTarget }

// ---- the copy that goes out for review ----

export const REVIEW_KIND = 'props-studio/review'

/** The processes sent to a reviewer, as they are baked into the review page. */
export interface ReviewBundle {
  kind: typeof REVIEW_KIND
  version: 1
  id: string
  title: string
  created: string
  /** who is asking for the review */
  from?: string
  /** a line or two to the reviewer, shown when they open it */
  note?: string
  processes: ProcessFile[]
}

/** A process without any comments: a reviewer starts from a clean page. */
export function stripComments(file: ProcessFile): ProcessFile {
  const { comments: _p, ...rest } = file
  return {
    ...rest,
    nodes: file.nodes.map((n) => { const { comments: _c, ...s } = n; return s }),
    edges: file.edges.map((e) => { const { comments: _c, ...l } = e; return l }),
  }
}

export function makeBundle(files: ProcessFile[], opts: { title: string; from?: string; note?: string }, now = new Date()): ReviewBundle {
  return {
    kind: REVIEW_KIND, version: 1, id: newCommentId().replace('c-', 'r-'), title: opts.title.trim() || 'Process review', created: now.toISOString(),
    ...(opts.from?.trim() ? { from: opts.from.trim() } : {}), ...(opts.note?.trim() ? { note: opts.note.trim() } : {}),
    processes: files.map(stripComments),
  }
}

/** The bundle as text that is safe inside a <script type="application/json"> tag. */
export const bundleText = (b: ReviewBundle) => JSON.stringify(b).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')

export function parseBundle(text: string): ReviewBundle {
  const d = JSON.parse(text) as Partial<ReviewBundle>
  if (!d || d.kind !== REVIEW_KIND || d.version !== 1 || !Array.isArray(d.processes) || typeof d.id !== 'string') throw new Error('This review file is damaged')
  return d as ReviewBundle
}
