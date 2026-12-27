import { useAtom, useAtomSet, useAtomValue } from '@effect/atom-react'
import { Effect } from 'effect'
import type { Place } from '../shared/domain.ts'
import type { Replaced } from '../shared/rpc/branches.ts'
import type { Repository } from '../shared/rpc/git.ts'
import { blockedAtom, partingOf, useUndisturbed, useUndo } from './branches.ts'
import { useCall } from './call.ts'
import { useAppCommands } from './commands.ts'
import { placeInAtom } from './files/state.ts'
import { IconButton } from './Icon.tsx'
import { UpdateFrom } from './StoppedBar.tsx'
import { terminalTallAtom } from './ui.ts'
import { useSlowAction } from './useGit.ts'

const BUTTON = 'shrink-0 rounded border border-line px-2 py-0.5 text-xs text-text hover:bg-panel disabled:opacity-40'
const MAX_NAMED = 3

/** Says which changes keep git from switching, and offers to stash them. */
export const BlockedBar = ({ place }: { readonly place: Place }) => {
  const [blocked, setBlocked] = useAtom(blockedAtom(useAtomValue(placeInAtom(place))))
  const { busy, run } = useSlowAction(place)
  const undisturbed = useUndisturbed(place)
  if (blocked === null) return null
  const { action, ignored, paths } = blocked
  const stash = async () => {
    if (await undisturbed()) run({ ...action, stash: true })
  }
  const more = paths.length - MAX_NAMED
  return (
    <section aria-label="Not switched" className="flex shrink-0 items-start gap-2 border-t border-line px-3 py-2">
      <div className="min-w-0 flex-1">
        <p role="alert" className="text-warn">
          Your {ignored ? 'ignored files' : 'changes'} are in the way of {action.name}
        </p>
        <p className="text-xs wrap-anywhere text-muted" title={paths.join('\n')}>
          {ignored && 'Move away first: '}
          {paths.slice(0, MAX_NAMED).join(', ')}
          {more > 0 && ` and ${more} more`}
        </p>
      </div>
      {!ignored && (
        <button type="button" disabled={busy} className={BUTTON} onClick={() => void stash()}>
          Stash and switch
        </button>
      )}
      <IconButton icon="close" label="Dismiss" onClick={() => setBlocked(null)} />
    </section>
  )
}

/** The last step that moved a branch or discarded something, with its way back. */
export const UndoBar = ({ place, repository }: { readonly place: Place; readonly repository: Repository }) => {
  const [undo, setUndo] = useUndo(place, repository)
  const { busy, run } = useSlowAction(place)
  const undisturbed = useUndisturbed(place)
  const call = useCall()
  const setTall = useAtomSet(terminalTallAtom)
  const takeBack = async () => {
    if (undo === null) return
    // What comes back is seen in the panel.
    setTall(false)
    if ('way' in undo) {
      const { way } = undo
      if (way._tag === 'Deleted' || way._tag === 'Pushed' || (await undisturbed())) run({ _tag: 'GoBack', way })
    } else if (await call((client) => client('PutBack', { place, discarded: undo.discarded }))) setUndo(null)
  }
  useAppCommands(
    undo && !busy && !repository.stopped
      ? [{ id: 'git-Undo', title: `Undo: ${undo.text}`, run: () => void takeBack() }]
      : [],
  )
  if (undo === null || repository.stopped) return null
  return (
    <section
      aria-label="Undo"
      className="flex shrink-0 items-center gap-2 border-t border-line py-1 pr-1.5 pl-3 text-xs"
    >
      <p role="status" className="min-w-0 flex-1 truncate text-muted" title={undo.text}>
        {undo.text}
      </p>
      <button type="button" disabled={busy} className={BUTTON} onClick={() => void takeBack()}>
        Undo
      </button>
      <IconButton icon="close" label="Dismiss" onClick={() => setUndo(null)} />
    </section>
  )
}

/** For a branch whose copy on the server went on by itself: brings that in, or replaces it after showing what goes. */
export const DivergedBar = ({ place, repository }: { readonly place: Place; readonly repository: Repository }) => {
  const parting = partingOf(repository)
  const { busy, run } = useSlowAction(place)
  const call = useCall()
  const push = async () => {
    const found: Array<Replaced> = []
    const isRead = await call((client) =>
      client('ReadReplaced', { place }).pipe(Effect.tap((it) => Effect.sync(() => found.push(it)))),
    )
    const [replaced] = found
    if (!isRead || !replaced) return
    const { branch, commits, from, seen, tip, unlisted } = replaced
    const subjects = commits.map(({ commit, subject }) => `${commit.slice(0, 7)} ${subject}`)
    if (await window.bridge.confirmGit({ _tag: 'ForcePush', from, commits: subjects, unlisted }))
      run({ _tag: 'ForcePush', branch, tip, seen })
  }
  useAppCommands(parting?.force && !busy ? [{ id: 'git-ForcePush', run: () => void push() }] : [])
  if (parting === null) return null
  return (
    <div className="flex h-9 shrink-0 items-center gap-2 border-b border-line px-3 text-xs text-muted">
      <span className="min-w-0 flex-1 truncate" title={`${repository.upstream?.behind} only on ${parting.from}`}>
        Diverged from {parting.from}
      </span>
      {parting.update && <UpdateFrom place={place} from={parting.from} />}
      {/* The backend knows better which one is the main branch, and refuses it. */}
      {parting.force && (
        <button type="button" disabled={busy} className={BUTTON} onClick={() => void push()}>
          Force push…
        </button>
      )}
    </div>
  )
}
