import { useAtom, useAtomSet, useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { useId, useRef, useState } from 'react'
import type { Place } from '../shared/domain.ts'
import type { BranchAction, Later } from '../shared/rpc/branches.ts'
import type { Commit, Repository } from '../shared/rpc/git.ts'
import { Item, NewBranch, onMenuKey } from './BranchMenu.tsx'
import { laterAtom, squashingAtom, unpushedAtom, useUndisturbed } from './branches.ts'
import { shownCommitAtom } from './history.ts'
import { IconButton } from './Icon.tsx'
import { useSlowAction } from './useGit.ts'

/** What can be done with a commit that is shown. */
export const CommitActions = (props: {
  readonly place: Place
  readonly commit: Commit
  readonly repository: Repository
}) => {
  const { commit, place, repository } = props
  const { branch, commit: tip } = repository
  const result = useAtomValue(laterAtom(place, repository, commit))
  const unpushed = useAtomValue(unpushedAtom(place, repository))
  const [squashing, setSquashing] = useAtom(squashingAtom(place))
  const setShown = useAtomSet(shownCommitAtom(place))
  const { busy, run } = useSlowAction(place)
  const undisturbed = useUndisturbed(place)
  const [open, setOpen] = useState(false)
  const [naming, setNaming] = useState(false)
  const id = useId()
  const menu = useRef<HTMLDivElement>(null)
  // Until it is read again after the branch changed, or the open menu would go.
  const known = useRef<{ readonly commit: Commit; readonly later: Later | null }>(null)
  if (AsyncResult.isSuccess(result)) known.current = { commit, later: result.value }
  else if (AsyncResult.isFailure(result)) known.current = null
  if (known.current?.commit !== commit || repository.stopped) return null
  const { later } = known.current
  const here = branch ?? 'HEAD'
  const joined = AsyncResult.isSuccess(unpushed) ? unpushed.value.findIndex((it) => it.commit === commit) + 1 : 0
  const act = async (action: BranchAction) => {
    menu.current?.hidePopover()
    if (await undisturbed()) run(action)
  }
  const reset = async () => {
    menu.current?.hidePopover()
    if (tip === null || later === null || !(await undisturbed())) return
    if (later.pushed > 0 && !(await window.bridge.confirmGit({ _tag: 'Reset', branch: here, pushed: later.pushed })))
      return
    run({ _tag: 'Reset', commit, tip })
  }
  return (
    <>
      <IconButton
        icon="more"
        label="What to do with this commit"
        title="Revert, branch, reset…"
        aria-haspopup="dialog"
        popoverTarget={id}
        disabled={busy}
      />
      <div
        ref={menu}
        id={id}
        popover="auto"
        role="dialog"
        aria-label="This commit"
        className="menu w-72 [position-area:bottom_span-left]"
        onKeyDown={onMenuKey}
        onToggle={({ newState }) => {
          setOpen(newState === 'open')
          setNaming(false)
          if (newState === 'open')
            requestAnimationFrame(() => menu.current?.querySelector<HTMLElement>('[data-item]')?.focus())
        }}
      >
        {open && naming && <NewBranch at={{ _tag: 'At', commit }} base={null} onMake={(action) => void act(action)} />}
        {open && !naming && (
          <>
            {later === null ? (
              <Item icon="apply" onPick={() => void act({ _tag: 'CherryPick', commit })}>
                Cherry-pick onto {here}
              </Item>
            ) : (
              <Item
                icon="undo"
                title="A new commit that takes it back"
                onPick={() => void act({ _tag: 'Revert', commit })}
              >
                Revert
              </Item>
            )}
            <Item icon="branch" onPick={() => setNaming(true)}>
              New branch here…
            </Item>
            {later !== null && later.all > 0 && (
              <Item icon="history" title="What came later stays, as staged changes" onPick={() => void reset()}>
                Reset to here, keep changes
              </Item>
            )}
            {joined > 1 && (
              <Item
                icon="shrink"
                onPick={() => {
                  menu.current?.hidePopover()
                  setShown(null)
                  setSquashing({ oldest: commit, written: squashing?.written ?? null })
                }}
              >
                Squash the last {joined}…
              </Item>
            )}
          </>
        )}
      </div>
    </>
  )
}
