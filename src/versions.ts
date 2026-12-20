// Version history of a process, kept as snapshots. Pure: the history is a value, and every function returns a new one.
// Where the history is kept (a file beside the process, git commits) is the storage layer's business.
import { diffProcess, type ProcessDiff } from './diff'
import { withoutRefs } from './refs'
import type { ProcessFile } from './types'

/** Notes on lines of the change log, by the line's key (see changelog.ts). */
export type Notes = Record<string, string>

/** One published version: a full copy of the process as it was when published. */
export interface VersionEntry {
  /** 1, 2, 3 … never reused */
  n: number
  /** When it was published, ISO 8601 */
  at: string
  /** What the version was for, written when it was published */
  note?: string
  /** Notes on the lines of this version's change log */
  notes?: Notes
  doc: ProcessFile
}

export interface HistoryFile {
  schemaVersion: 1
  kind: 'history'
  /** The id of the process these belong to */
  process: string
  /** Oldest first */
  versions: VersionEntry[]
  /** Notes on the change log of the version being worked on. They move into that version when it is published. */
  draftNotes?: Notes
}

export const HISTORY_EXT = /\.raci-history\.json$/i
export const isHistoryPath = (p: string) => HISTORY_EXT.test(p)
/** Versions of a.raci.json live in a.raci-history.json beside it. */
export const historyPathFor = (processPath: string) => `${processPath.replace(/\.raci\.json$/i, '')}.raci-history.json`

export const blankHistory = (process: string): HistoryFile => ({ schemaVersion: 1, kind: 'history', process, versions: [] })

export const latestVersion = (h: HistoryFile): VersionEntry | undefined => h.versions[h.versions.length - 1]

const canon = (f: ProcessFile) => JSON.stringify(f)
/** True when two process files hold the same content, whatever order their keys came in. */
export const sameProcess = (a: ProcessFile, b: ProcessFile) => canon(sortKeys(withoutRefs(a))) === canon(sortKeys(withoutRefs(b)))
function sortKeys(v: unknown): ProcessFile {
  const walk = (x: unknown): unknown =>
    Array.isArray(x) ? x.map(walk) : x && typeof x === 'object' ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, walk((x as Record<string, unknown>)[k])])) : x
  return walk(v) as ProcessFile
}

export type VersionState = 'published' | 'draft'

export interface VersionStatus {
  /** published: the process is exactly the latest published version. draft: it has changes since (work in progress). */
  state: VersionState
  /** The number this process is, or will become when published */
  number: number
  /** "v3", or "v4 · WIP" */
  label: string
  /** The latest published version, when there is one */
  published?: VersionEntry
}

/**
 * Where the process is kept, when that matters for whether it counts as published.
 * Published means "on the main line": on GitHub that is the default branch, and in a folder that is a git clone it is the
 * branch the clone calls main. On any other branch the process is work in progress until it has been merged.
 */
export interface VersionContext {
  /** True on a branch other than the main one: always work in progress, whatever has been published on the branch */
  branchWip?: boolean
  /** The name of that branch, for messages */
  branch?: string
  /** The history on the main line, when it can be read (GitHub). The process counts as published when it equals its latest version. */
  trunk?: HistoryFile
}

export function statusOf(h: HistoryFile, doc: ProcessFile, ctx: VersionContext = {}): VersionStatus {
  const last = latestVersion(h)
  const matches = !!last && sameProcess(last.doc, doc)
  const onTrunk = ctx.trunk ? latestVersion(ctx.trunk) : undefined
  const trunkMatches = !!onTrunk && sameProcess(onTrunk.doc, doc)
  // on a side branch the process is published only once it is the same as what the main line has
  const published = ctx.branchWip ? trunkMatches : matches
  if (published) {
    const v = ctx.branchWip ? onTrunk! : last!
    return { state: 'published', number: v.n, label: `v${v.n}`, published: v }
  }
  const number = matches ? last!.n : Math.max(last?.n ?? 0, onTrunk?.n ?? 0) + 1
  return { state: 'draft', number, label: `v${number} · WIP`, published: ctx.trunk ? onTrunk : last }
}

/**
 * The version to compare with. For work in progress, the last published version (on a side branch: what the main line has).
 * For a process that is published, the version before it.
 */
export function previousVersion(h: HistoryFile, doc: ProcessFile, ctx: VersionContext = {}): VersionEntry | undefined {
  const st = statusOf(h, doc, ctx)
  if (ctx.trunk) {
    if (st.state === 'draft') return latestVersion(ctx.trunk)
    const i = ctx.trunk.versions.findIndex((v) => v.n === st.number)
    return i > 0 ? ctx.trunk.versions[i - 1] : undefined
  }
  const last = latestVersion(h)
  // work in progress with changes: compare with the last version. Otherwise the process is that last version
  // (published, or published on a side branch), so compare with the one before it.
  if (st.state === 'draft' && !(last && sameProcess(last.doc, doc))) return last
  return h.versions[h.versions.length - 2]
}

export function diffAgainstPrevious(h: HistoryFile, doc: ProcessFile, ctx: VersionContext = {}): { base: VersionEntry | undefined; diff: ProcessDiff } {
  const base = previousVersion(h, doc, ctx)
  return { base, diff: diffProcess(base?.doc, doc) }
}

/** Publishes the process as the next version. Returns the same history when nothing changed since the last one. Notes written on the draft move into the new version. */
export function publish(h: HistoryFile, doc: ProcessFile, opts: { at: string; note?: string }): { history: HistoryFile; entry?: VersionEntry } {
  const last = latestVersion(h)
  if (last && sameProcess(last.doc, doc)) return { history: h }
  const notes = h.draftNotes && Object.keys(h.draftNotes).length ? { ...h.draftNotes } : undefined
  const entry: VersionEntry = {
    n: (last?.n ?? 0) + 1,
    at: opts.at,
    ...(opts.note?.trim() ? { note: opts.note.trim() } : {}),
    ...(notes ? { notes } : {}),
    doc: structuredClone(doc),
  }
  const { draftNotes: _moved, ...rest } = h
  return { history: { ...rest, process: doc.id, versions: [...h.versions, entry] }, entry }
}

/** Which notes: those of a published version, or of the version being worked on. */
export type NoteScope = number | 'draft'

export const notesOf = (h: HistoryFile, scope: NoteScope): Notes => (scope === 'draft' ? h.draftNotes : h.versions.find((v) => v.n === scope)?.notes) ?? {}

/** Sets, changes or (with empty text) removes the note on one line of a change log. */
export function setNote(h: HistoryFile, scope: NoteScope, key: string, text: string): HistoryFile {
  const clean = text.trim()
  const next = { ...notesOf(h, scope) }
  if (clean) next[key] = clean
  else delete next[key]
  const out = Object.keys(next).length ? next : undefined
  if (scope === 'draft') {
    const { draftNotes: _old, ...rest } = h
    return out ? { ...rest, draftNotes: out } : rest
  }
  return { ...h, versions: h.versions.map((v) => (v.n === scope ? withNotes(v, out) : v)) }
}

function withNotes(v: VersionEntry, notes: Notes | undefined): VersionEntry {
  const { notes: _old, ...rest } = v
  return notes ? { ...rest, notes } : rest
}

/** Changes the note written when a version was published. */
export function setVersionNote(h: HistoryFile, n: number, text: string): HistoryFile {
  const clean = text.trim()
  return { ...h, versions: h.versions.map((v) => { if (v.n !== n) return v; const { note: _old, ...rest } = v; return clean ? { ...rest, note: clean } : rest }) }
}

/** Keeps only the newest `keep` versions (the browser store keeps two: enough to compare). */
export function trimHistory(h: HistoryFile, keep: number): HistoryFile {
  return h.versions.length <= keep ? h : { ...h, versions: h.versions.slice(h.versions.length - keep) }
}

/** The process as it was in an earlier version, as a draft to compare or to start again from. */
export const versionDoc = (h: HistoryFile, n: number): ProcessFile | undefined => h.versions.find((v) => v.n === n)?.doc

// ---- files ----

export function serializeHistory(h: HistoryFile): string {
  const has = (n?: Notes): n is Notes => !!n && Object.keys(n).length > 0
  const out = {
    schemaVersion: 1,
    kind: 'history',
    process: h.process,
    versions: h.versions.map((v) => ({ n: v.n, at: v.at, ...(v.note ? { note: v.note } : {}), ...(has(v.notes) ? { notes: v.notes } : {}), doc: v.doc })),
    ...(has(h.draftNotes) ? { draftNotes: h.draftNotes } : {}),
  }
  return JSON.stringify(out, null, 2) + '\n'
}

const isNotes = (x: unknown): x is Notes => !!x && typeof x === 'object' && !Array.isArray(x) && Object.values(x).every((t) => typeof t === 'string')

export function parseHistory(text: string): HistoryFile {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    throw new Error('Not valid JSON')
  }
  const d = data as Partial<HistoryFile> | null
  const problems: string[] = []
  if (!d || typeof d !== 'object' || Array.isArray(d)) throw new Error('Not a history file')
  if (d.schemaVersion !== 1) problems.push(d.schemaVersion === undefined ? 'Missing schemaVersion' : `Unsupported schemaVersion ${JSON.stringify(d.schemaVersion)}`)
  if (d.kind !== 'history') problems.push('This is not a history file (kind must be "history")')
  if (typeof d.process !== 'string' || !d.process) problems.push('Missing the process id')
  if (!Array.isArray(d.versions)) problems.push('"versions" must be a list')
  else {
    const seen = new Set<number>()
    d.versions.forEach((v, i) => {
      if (!v || typeof v !== 'object') return void problems.push(`Version ${i + 1} is not an object`)
      if (!Number.isInteger(v.n) || v.n < 1) problems.push(`Version ${i + 1} needs a number from 1 up`)
      else if (seen.has(v.n)) problems.push(`Duplicate version ${v.n}`)
      else if (i > 0 && v.n <= d.versions![i - 1].n) problems.push(`Version ${v.n} is out of order`)
      seen.add(v.n)
      if (typeof v.at !== 'string' || Number.isNaN(Date.parse(v.at))) problems.push(`Version ${v.n} needs a date`)
      if (!v.doc || typeof v.doc !== 'object' || (v.doc as ProcessFile).schemaVersion !== 1 || !Array.isArray((v.doc as ProcessFile).nodes)) problems.push(`Version ${v.n} does not hold a process`)
      if (v.notes !== undefined && !isNotes(v.notes)) problems.push(`The notes of version ${v.n} must be text by line`)
    })
  }
  if (d.draftNotes !== undefined && !isNotes(d.draftNotes)) problems.push('"draftNotes" must be text by line')
  if (problems.length) throw new Error(problems.slice(0, 5).join('. '))
  return d as HistoryFile
}
