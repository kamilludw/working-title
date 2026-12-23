import { useAtomSet } from '@effect/atom-react'
import { Effect } from 'effect'
import { useState } from 'react'
import type { ItemId, PathChange, ThreadId } from '../shared/domain.ts'
import { useCall } from './call.ts'
import { IconButton } from './Icon.tsx'
import { draftsAtom, openedAtom } from './ui.ts'

const VERBS: Record<PathChange['kind'], string> = { add: 'comes back', delete: 'goes', update: 'changes back' }

/** Going back to a message: its files, or in a new thread. `text` is null for an earlier restore, which can only be undone. */
export const MessageActions = (props: {
  readonly threadId: ThreadId
  readonly itemId: ItemId
  readonly text: string | null
  /** While an agent works, its files are not to be touched. */
  readonly working: boolean
}) => {
  const { itemId, text, threadId, working } = props
  const call = useCall()
  const open = useAtomSet(openedAtom)
  const setDraft = useAtomSet(draftsAtom)
  const [changes, setChanges] = useState<ReadonlyArray<PathChange> | null>(null)
  const at = { threadId, itemId }
  const preview = () =>
    call((client) => client('PreviewRestore', at).pipe(Effect.tap((found) => Effect.sync(() => setChanges(found)))))
  const restore = async () => {
    if (await call((client) => client('RestoreFiles', at))) setChanges(null)
  }
  const fork = () =>
    call((client) =>
      client('ForkThread', at).pipe(
        Effect.tap(({ id }) =>
          Effect.sync(() => {
            setDraft({ id, text: text ?? '' })
            open(id)
          }),
        ),
      ),
    )
  return (
    <>
      <span className="flex shrink-0 text-muted">
        <IconButton
          icon="undo"
          label={text === null ? 'Undo this' : 'Put the files back to how they were here'}
          disabled={working}
          onClick={() => void preview()}
        />
        {text !== null && <IconButton icon="fork" label="New thread from here" onClick={() => void fork()} />}
      </span>
      {changes && (
        <section aria-label="Put files back" className="w-full space-y-2 rounded-lg border border-line p-3">
          {changes.length === 0 ? (
            <p>The files are still as they were then.</p>
          ) : (
            <>
              <p>Undoes everything since then, also what you or others changed:</p>
              <ul className="max-h-60 overflow-y-auto font-mono text-xs">
                {changes.map(({ kind, path }) => (
                  <li key={path} className="flex justify-between gap-4">
                    <span className="truncate">{path}</span>
                    <span className="shrink-0 text-muted">{VERBS[kind]}</span>
                  </li>
                ))}
              </ul>
            </>
          )}
          <div className="flex gap-2">
            {changes.length > 0 && (
              <button
                type="button"
                disabled={working}
                className="rounded border border-line px-2 py-0.5 hover:bg-panel disabled:opacity-50"
                onClick={() => void restore()}
              >
                Put back {changes.length === 1 ? '1 file' : `${changes.length} files`}
              </button>
            )}
            <button type="button" className="px-1 text-muted hover:text-text" onClick={() => setChanges(null)}>
              Close
            </button>
          </div>
        </section>
      )}
    </>
  )
}
