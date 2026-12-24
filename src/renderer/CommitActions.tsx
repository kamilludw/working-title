import { useAtomSet, useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { useId, useRef, useState } from 'react'
import type { Place } from '../shared/domain.ts'
import type { BranchAction } from '../shared/rpc/branches.ts'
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
  const setSquashing = useAtomSet(squashingAtom(place))
  const setShown = useAtomSet(shownCommitAtom(place))
  const { busy, run } = useSlowAction(place)
  const undisturbed = useUndisturbed(place)
  const [open, setOpen] = useState(false)
  const [naming, setNaming] = useState(false)
  const id = useId()
  const menu = useRef<HTMLDivElement>(null)
  if (!AsyncResult.isSuccess(result) || repository.stopped) return null
  const later = result.value
  const here = branch ?? 'here'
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
                Reset {here} to here, keep changes
              </Item>
            )}
            {joined > 1 && (
              <Item
                icon="shrink"
                onPick={() => {
                  menu.current?.hidePopover()
                  setShown(null)
                  setSquashing(joined)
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
