import { useAtomSet, useAtomValue } from '@effect/atom-react'
import { Effect } from 'effect'
import { useEffect, useRef } from 'react'
import type { Place } from '../shared/domain.ts'
import type { ChangedFile, Comparison, Diff } from '../shared/rpc/git.ts'
import { fingerprintOf, type Part } from '../shared/rpc/parts.ts'
import { undoAtom } from './branches.ts'
import { useCall } from './call.ts'
import { nextTo, openKey } from './changedFiles.ts'
import { placeInAtom } from './files/state.ts'
import type { PartActions, Taking } from './partControls.ts'
import { useSlowAction } from './useGit.ts'
import { nameOf } from './worktrees.ts'

const count = (parts: ReadonlyArray<Part>) =>
  parts.reduce((sum, { after, before }) => sum + Math.max(after.to - after.from, before.to - before.from), 0)

const waysFor = (comparison: Comparison, { from, status, submodule }: ChangedFile): ReadonlyArray<Taking> => {
  if (submodule || status === 'conflicted') return []
  if (comparison._tag === 'Staged') return ['unstage']
  if (comparison._tag !== 'Unstaged' || from !== null) return []
  // Of a file that is new or gone, discarding is for the file.
  return status === 'modified' || status === 'untracked' ? ['stage', 'discard'] : ['stage']
}

/** Staging and discarding parts of the diff that is shown. `ref` is for what it is in. */
export const usePartActions = (place: Place, comparison: Comparison, file: ChangedFile, diff: Diff | null) => {
  const call = useCall()
  const { busy } = useSlowAction(place)
  const setUndo = useAtomSet(undoAtom(useAtomValue(placeInAtom(place))))
  const ref = useRef<HTMLDivElement>(null)
  /** What it was done to. Until the next diff is there, its lines are not where they are shown. */
  const done = useRef<Diff | null>(null)
  const hadFocus = useRef(false)

  // The keyboard goes on from here, also when nothing of the diff or the file is left.
  useEffect(() => {
    const isElsewhere = document.activeElement !== document.body
    const content = ref.current?.querySelector<HTMLElement>('.cm-content')
    // Without lines there is nothing to go to, and the file is about to leave the list.
    if (!hadFocus.current || (!isElsewhere && !content)) return
    if (!isElsewhere) content?.focus({ preventScroll: true })
    hadFocus.current = false
  }, [diff])
  useEffect(
    () => () => {
      if (!hadFocus.current) return
      requestAnimationFrame(() => {
        if (document.activeElement !== document.body) return
        const rows = [...document.querySelectorAll<HTMLElement>('[data-scroller]:not(.hidden) [data-file]')]
        const key = nextTo(
          rows.map((row) => row.dataset.file ?? ''),
          openKey(comparison, file.path),
        )
        rows
          .find((row) => row.dataset.file === key)
          ?.querySelector<HTMLElement>('[aria-expanded]')
          ?.focus()
      })
    },
    [],
  )

  const take = async (how: Taking, parts: ReadonlyArray<Part>) => {
    if (busy || diff?._tag !== 'Text' || done.current === diff) return
    done.current = diff
    hadFocus.current = ref.current?.contains(document.activeElement) ?? false
    const { from, path, submodule } = file
    const seen = await fingerprintOf(diff)
    const payload = { place, diff: { comparison, path, from, submodule }, seen, how, parts }
    const isTaken = await call((client) =>
      client('ApplyParts', payload).pipe(
        Effect.tap((discarded) =>
          Effect.sync(() => {
            if (discarded === null) return
            setUndo((last) => {
              // Several in a row are taken back together, or only the last one could be.
              const before = last && 'discarded' in last && last.discarded.path === path ? last : null
              const isNext = before?.discarded.after === discarded.before
              const lines = count(parts) + (isNext ? before.lines : 0)
              return {
                text: `Discarded ${lines === 1 ? '1 line' : `${lines} lines`} of ${nameOf(path)}`,
                discarded: isNext ? { ...discarded, before: before.discarded.before } : discarded,
                lines,
              }
            })
          }),
        ),
      ),
    )
    if (!isTaken) done.current = null
  }
  const ways = waysFor(comparison, file)
  const actions: PartActions | null = ways.length > 0 ? { ways, take } : null
  return { actions, ref }
}
