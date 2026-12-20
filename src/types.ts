// The process file (see process-raci.schema.json). Pure data, no behaviour.

export const LETTERS = ['A', 'R', 'C', 'I'] as const
export type Letter = (typeof LETTERS)[number]
export type Raci = Partial<Record<Letter, string[]>>

/**
 * task, decision, start and end are the flowchart basics. A document is a record the process makes or uses (it is listed
 * in the Records tab); a process is a step that stands for another process.
 */
export const STEP_TYPES = ['task', 'decision', 'start', 'end', 'document', 'process'] as const

export interface Role { id: string; name: string; department?: string; metadata?: Record<string, unknown> }
export interface Lane { id: string; name: string; roles?: string[]; metadata?: Record<string, unknown> }
export interface Point { x: number; y: number }
/** A hyperlink or a storage path to something that belongs to a step: a document, a page, a folder. */
export interface Attachment {
  id: string
  title: string
  /** A web address, or a path such as \\server\share\file.docx or /Volumes/Team/plan.pdf */
  url: string
  /** Where it is kept, such as SharePoint or Google Drive. Worked out from the address when empty. */
  platform?: string
}
/** Who may change a document and who may only read it, by role id. */
export interface Access { editors?: string[]; readers?: string[] }
/** Points at another process of the workspace by its id; the path is only a hint for finding the file. */
export interface ProcessRef { process: string; step?: string; path?: string }
/** A hand-off to another process: an end step to the start of another one, or any step to a document in another one. */
export interface Handoff extends ProcessRef { id: string; step: string; label?: string }
/** A note left on a step, a link or the whole process by an editor or reviewer. Kept apart from the author's own `notes`. */
export interface Comment {
  /** unique on the thing it is on; random, so comments from different people never clash */
  id: string
  author: string
  /** when it was written, ISO date and time */
  at: string
  text: string
  /** the author of the process has dealt with it */
  resolved?: boolean
  /** on a step: the comment is about its RACI, or about its document record, not the step as a whole */
  about?: 'raci' | 'record'
}

export interface Step {
  id: string
  type: string
  label: string
  lane?: string
  position?: Point
  description?: string
  sla?: string
  notes?: string
  raci?: Raci
  /** Hyperlinks and storage paths. On a document step they say where the document is kept. */
  attachments?: Attachment[]
  /** For a document step: who may edit it and who may only read it. Who is responsible is its R in the RACI. */
  access?: Access
  /** The process this step stands for. Any step can carry it; a Process step is made for it. */
  subprocess?: ProcessRef
  handoffs?: Handoff[]
  comments?: Comment[]
  metadata?: Record<string, unknown>
}
export interface Link {
  id: string
  source: string
  target: string
  label?: string
  condition?: string
  comments?: Comment[]
  metadata?: Record<string, unknown>
}
/** The shapes a legend can explain, which are also the shapes a step can be drawn as in an exported drawing. */
export const SHAPES = ['task', 'subprocess', 'decision', 'terminator', 'document', 'database', 'note', 'group'] as const
export type ShapeKind = (typeof SHAPES)[number]
/** One entry of the drawing's key: what a shape and colour stand for. */
export interface LegendItem { label: string; shape: ShapeKind; color?: string; /** kept, but not drawn */ off?: boolean; /** ties blocks to this entry, once it has been edited */ id?: string; /** blocks of this kind grow to show their whole name */ grow?: boolean }
/** How a step is drawn when it differs from the plain shape for its type (kept in the step's `metadata.look`). */
export interface Look { shape?: ShapeKind; color?: string; /** the id of the legend entry it follows */ entry?: string }
export const lookOf = (s: Step): Look => (s.metadata?.look ?? {}) as Look

/** What the app keeps in a block's or line's `metadata` for itself: its short key, the frame it is in, a frame's own mark, how it is drawn, the route of a line. Not "extra fields": nobody types these. */
export const OWN_METADATA = ['ref', 'group', 'kind', 'look', 'via']
export const isOwnMetadata = (key: string) => OWN_METADATA.includes(key)
/** The shape a step is drawn as: the one chosen for it, or else a diamond for a decision. */
export const drawnShape = (s: Step): ShapeKind | undefined => lookOf(s).shape ?? (s.type === 'decision' ? 'decision' : undefined)
export interface ProcessFile {
  schemaVersion: 1
  id: string
  name?: string
  description?: string
  /** the heading shown on the diagram and on exported drawings */
  title?: string
  legend?: LegendItem[]
  roles: Role[]
  lanes?: Lane[]
  nodes: Step[]
  edges: Link[]
  comments?: Comment[]
  metadata?: Record<string, unknown>
}

/** A step that should carry RACI assignments (tasks, custom types, or anything already assigned). */
/** A box that stands for something outside this process (or a group drawn around steps), not work to be assigned. */
export const isNeighbour = (s: Step) => ['junction', 'group', 'external-process', 'active-process'].includes(s.metadata?.kind as string)
/** A task that only opens another process is not work to be assigned: it needs RACI only when it already has some. A Process step does need it. */
export const needsRaci = (s: Step) =>
  (s.type === 'task' || s.type === 'document' || s.type === 'process' || s.type.startsWith('x-')) && !(!s.raci && (isNeighbour(s) || (s.type !== 'process' && !!s.subprocess)))
export const hasRaci = (s: Step) => needsRaci(s) || !!s.raci

// ---- the workspace file: what is shared by every process in one folder, repository or browser store ----

export interface Person {
  id: string
  name: string
  email?: string
  phone?: string
  title?: string
  /** A short text such as an emoji, or a small picture as a data: URL. Initials are shown when empty. */
  icon?: string
  /** Background colour behind the icon or initials */
  color?: string
  /** The roles this person fills, by workspace role id */
  roles: string[]
  notes?: string
  metadata?: Record<string, unknown>
}
/** A named set of processes, such as "Hiring" or "Month end". Groups can sit inside other groups. Processes are named by id, so renaming a file keeps its place. */
export interface ProcessGroup {
  id: string
  name: string
  /** The group this one sits inside. Top-level groups have none. */
  parent?: string
  /** Process ids, in the order shown. A process belongs to one group. */
  processes: string[]
  description?: string
  metadata?: Record<string, unknown>
}
export interface WorkspaceFile {
  schemaVersion: 1
  kind: 'workspace'
  id: string
  name?: string
  /** Roles shared by all processes. A process role with the same id (or name) is the same role. */
  roles: Role[]
  people: Person[]
  groups?: ProcessGroup[]
  metadata?: Record<string, unknown>
}
