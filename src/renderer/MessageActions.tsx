import { useAtom, useAtomSet, useAtomValue } from '@effect/atom-react'
import { Effect } from 'effect'
import { Atom } from 'effect/reactivity'
import { useState } from 'react'
import { type ItemId, type Message, type PathChange, SCRATCH, type ThreadId } from '../shared/domain.ts'
import { CopyButton } from './CopyButton.tsx'
import { useCall } from './call.ts'
import { useHasDraft } from './formDraft.ts'
import { IconButton } from './Icon.tsx'
import { TemplateForm } from './Templates.tsx'
import { draftsAtom, openedAtom, openedProjectAtom } from './ui.ts'

const VERBS: Record<PathChange['kind'], string> = { add: 'comes back', delete: 'goes', update: 'changes back' }

/** Whether a chat's files are being put back. The agent has nothing to do with it, though the chat is taken. */
export const restoringAtom = Atom.family((_: ThreadId) => Atom.make(false).pipe(Atom.keepAlive))

/** Going back to a message: its files, or in a new thread. `message` is null for an earlier restore, which can only be undone. */
export const MessageActions = (props: {
  readonly threadId: ThreadId
  readonly itemId: ItemId
  readonly message: Message | null
  /** While an agent works, its files are not to be touched. */
  readonly working: boolean
  /** Sent while the agent worked, so there are no files of that moment. */
  readonly during?: boolean | undefined
}) => {
  const { during = false, itemId, message, threadId, working } = props
  const call = useCall()
  const open = useAtomSet(openedAtom)
  const setDraft = useAtomSet(draftsAtom)
  const project = useAtomValue(openedProjectAtom)
  const keepAs = `template/from/${threadId}/${itemId}`
  const [saving, setSaving] = useState(useHasDraft(keepAs))
  const [changes, setChanges] = useState<ReadonlyArray<PathChange> | null>(null)
  const [restoring, setRestoring] = useAtom(restoringAtom(threadId))
  const at = { threadId, itemId }
  const [looking, setLooking] = useState(false)
  const preview = async () => {
    setLooking(true)
    await call((client) =>
      client('PreviewRestore', at).pipe(Effect.tap((found) => Effect.sync(() => setChanges(found)))),
    )
    setLooking(false)
  }
  const restore = async () => {
    setRestoring(true)
    if (await call((client) => client('RestoreFiles', at))) setChanges(null)
    setRestoring(false)
  }
  const fork = () =>
    call((client) =>
      client('ForkThread', at).pipe(
        Effect.tap(({ id }) =>
          Effect.sync(() => {
            if (message) setDraft({ id, message })
            open(id)
          }),
        ),
      ),
    )
  return (
    <>
      <span className="flex shrink-0 text-muted">
        {/* Its folder is in no repo, so nothing is kept. */}
        {project?.id !== SCRATCH && (
          <IconButton
            icon="undo"
            label={
              during
                ? 'Sent while the agent worked. Put the files back at the message before'
                : message === null
                  ? 'Undo this'
                  : 'Put the files back to how they were here'
            }
            disabled={working || during}
            aria-busy={looking}
            pending={looking}
            onClick={() => void preview()}
          />
        )}
        {message !== null && <IconButton icon="fork" label="New chat from here" onClick={() => void fork()} />}
        {message !== null && message.text !== '' && (
          <>
            <IconButton icon="bookmark" label="Save as template" onClick={() => setSaving(true)} />
            <CopyButton label="Copy text" text={message.text} />
          </>
        )}
      </span>
      {saving && message && project && (
        <TemplateForm
          template={{ id: null, projectId: null, name: '', text: message.text }}
          project={project}
          keepAs={keepAs}
          onClose={() => setSaving(false)}
        />
      )}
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
                disabled={working || restoring}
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
