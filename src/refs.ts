// A short key for every block and line, to point at them in writing: "02-B14", "02-L7". A key is given once, kept in
// the file, and never used again after its block or line is deleted.
import type { ProcessFile } from './types'

interface Counters { b: number; l: number }

export function prefixOf(file: ProcessFile): string {
  const page = (file.metadata?.source as { drawingPage?: string } | undefined)?.drawingPage
  return (file.metadata?.refPrefix as string | undefined) ?? /^\d+/.exec(page ?? '')?.[0] ?? ''
}

export function refOf(file: ProcessFile, item: { metadata?: Record<string, unknown> }): string {
  const ref = item.metadata?.ref as string | undefined
  const prefix = prefixOf(file)
  return ref ? (prefix ? `${prefix}-${ref}` : ref) : ''
}

/** A block or line without its key. The key is bookkeeping, not content: two copies that differ only in it are the same. */
export function withoutKey<T extends { metadata?: Record<string, unknown> }>(item: T): T {
  if (!item.metadata || !('ref' in item.metadata)) return item
  const { ref: _ref, ...metadata } = item.metadata
  const { metadata: _own, ...rest } = item
  return (Object.keys(metadata).length ? { ...rest, metadata } : rest) as T
}

/** The file with no keys at all, for telling whether two versions of it hold the same content. */
export function withoutRefs(file: ProcessFile): ProcessFile {
  const { refs: _counters, ...metadata } = file.metadata ?? {}
  const { metadata: _own, ...rest } = file
  return { ...rest, nodes: file.nodes.map(withoutKey), edges: file.edges.map(withoutKey), ...(Object.keys(metadata).length ? { metadata } : {}) }
}

/** The same file if everything already has its own key. */
export function withRefs(file: ProcessFile): ProcessFile {
  const had = (file.metadata?.refs as Counters | undefined) ?? { b: 0, l: 0 }
  const next = { ...had }
  const give = <T extends { metadata?: Record<string, unknown> }>(list: T[], letter: 'B' | 'L', count: 'b' | 'l'): T[] => {
    const own = new RegExp(`^${letter}(\\d+)$`)
    for (const x of list) next[count] = Math.max(next[count], Number(own.exec(String(x.metadata?.ref ?? ''))?.[1] ?? 0))
    const seen = new Set<string>()
    let changed = false
    const out = list.map((x) => {
      const ref = String(x.metadata?.ref ?? '')
      // a copy arrives with the key of what it was copied from
      if (own.test(ref) && !seen.has(ref)) return (seen.add(ref), x)
      changed = true
      return { ...x, metadata: { ...(x.metadata ?? {}), ref: `${letter}${++next[count]}` } }
    })
    return changed ? out : list
  }
  const nodes = give(file.nodes, 'B', 'b')
  const edges = give(file.edges, 'L', 'l')
  if (nodes === file.nodes && edges === file.edges && next.b === had.b && next.l === had.l) return file
  return { ...file, nodes, edges, metadata: { ...(file.metadata ?? {}), refs: next } }
}
