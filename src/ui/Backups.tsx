// Older copies of a process: the automatic backups (one a day, taken before the first change, and one before every restore),
// copies named in earlier releases, and dated copies brought in with an import. Published versions and the change log are in Versions.tsx.
import { useEffect, useMemo, useState } from 'react'
import { CHANGE_GROUPS, changesSince, importedVersions, keepVersion, readVersions, type Version } from '../backups'
import { parseProcess, serialize } from '../model'
import { describeError, type FileEntry, type StorageAdapter } from '../storage/types'
import type { ProcessFile } from '../types'
import { Dialog, plural } from './kit'

interface Item { key: string; title: string; hint: string; backup?: boolean; load(): Promise<string> }

const when = (at: number) => new Date(at).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' })

export function BackupsDialog(props: { store: StorageAdapter; path: string; file: ProcessFile; entries: FileEntry[]; readOnly: boolean; onRestore(file: ProcessFile): void; onClose(): void }) {
  const { store, path, file } = props
  const [versions, setVersions] = useState<Version[]>()
  const [picked, setPicked] = useState<string>()
  const [older, setOlder] = useState<{ key: string; file?: ProcessFile; error?: string }>()
  const [error, setError] = useState<string>()
  const ownHistory = !store.autosave

  useEffect(() => void readVersions(store, path).then(setVersions, (e) => (setVersions([]), setError(describeError(e)))), [store, path])

  const items: Item[] = useMemo(() => [
    ...(versions ?? []).map((v, i) => ({ key: `v${v.at}-${i}`, title: v.named ? v.label! : when(v.at), hint: v.named ? when(v.at) : (v.label ?? 'Backup'), backup: !v.named, load: async () => v.content })),
    ...importedVersions(props.entries, path).map((h) => ({ key: h.path, title: h.date, hint: 'From your original files', load: async () => (await store.read(h.path)).content })),
  ], [versions, props.entries, path, store])

  const copies = items.filter((x) => !x.backup)
  const backups = items.filter((x) => x.backup)
  const current = items.find((x) => x.key === picked) ?? copies[0] ?? backups[0]
  useEffect(() => {
    if (!current) return
    let off = false
    current.load().then(
      (text) => !off && setOlder({ key: current.key, file: parseProcess(text) }),
      (e) => !off && setOlder({ key: current.key, error: describeError(e) }),
    )
    return () => void (off = true)
  }, [current?.key])

  const shown = older && older.key === current?.key ? older : undefined
  const since = useMemo(() => (shown?.file ? changesSince(shown.file, file) : []), [shown?.file, file])
  const groups = CHANGE_GROUPS.filter((g) => since.some((c) => c.group === g))

  const restore = async () => {
    if (!shown?.file) return
    try {
      await keepVersion(store, path, serialize(file), 'Before a restore')
    } catch (e) {
      return setError(`Not restored, because the present version could not be kept: ${describeError(e)}`)
    }
    props.onRestore(shown.file)
    props.onClose()
  }

  const row = (x: Item) => (
    <li key={x.key}><button type="button" aria-current={x.key === current?.key} onClick={() => setPicked(x.key)}><b>{x.title}</b><span>{x.hint}</span></button></li>
  )

  return (
    <Dialog title="Backups" size="large" onClose={props.onClose}>
      {ownHistory && <p className="hint">Each commit is kept in your repository’s history on GitHub. The list below holds only the dated copies from an import.</p>}
      <p className="hint">A safety net: one copy a day, taken before the first change, and one before every restore. Versions you publish, and what changed in each, are under Versions.</p>
      {error && <p className="problem">{error}</p>}
      {versions && !items.length && <p className="notice">No backups yet. The first is taken the next time this process changes.</p>}
      {!!items.length && (
        <div className="backups-grid">
          <div className="backup-list">
            {!!copies.length && <ul aria-label="Copies">{copies.map(row)}</ul>}
            {!!backups.length && (
              <details open={!copies.length}>
                <summary>Automatic backups ({backups.length})</summary>
                <ul aria-label="Automatic backups">{backups.map(row)}</ul>
              </details>
            )}
          </div>
          <section aria-live="polite">
            {!current && <p className="hint">Pick a backup to see it.</p>}
            {shown?.error && <p className="problem">{shown.error}</p>}
            {shown?.file && (
              <>
                <div className="backup-head">
                  <b>{since.length ? `${plural(since.length, 'change')} from this copy to now` : 'Same as now'}</b>
                  {!props.readOnly && <button className="btn primary" disabled={!since.length} onClick={() => void restore()}>Restore this copy</button>}
                </div>
                {groups.map((g) => (
                  <div key={g}>
                    <h4>{g}</h4>
                    <ul className="change-list">{since.filter((c) => c.group === g).map((c, i) => <li key={i}>{c.text}</li>)}</ul>
                  </div>
                ))}
              </>
            )}
          </section>
        </div>
      )}
    </Dialog>
  )
}
