import { useAtom, useAtomSet, useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { useEffect, useRef } from 'react'
import type { Place } from '../shared/domain.ts'
import type { UnpushedCommit } from '../shared/rpc/branches.ts'
import type { Repository } from '../shared/rpc/git.ts'
import { squashingAtom, unpushedAtom, useUndisturbed } from './branches.ts'
import { useAppCommands } from './commands.ts'
import { isFinishKey } from './finishKey.ts'
import { terminalTallAtom } from './ui.ts'
import { useSlowAction } from './useGit.ts'

const BUTTON = 'rounded border border-line px-2 py-0.5 text-xs hover:bg-panel disabled:opacity-40'

/** Those of the last commits that can be joined. Empty while that isn't known. */
const useUnpushed = (place: Place, repository: Repository): ReadonlyArray<UnpushedCommit> => {
  const result = useAtomValue(unpushedAtom(place, repository))
  return AsyncResult.isSuccess(result) && !repository.stopped ? result.value : []
}

/** Starts joining commits. Nothing when there are none to join. */
export const SquashButton = ({ place, repository }: { readonly place: Place; readonly repository: Repository }) => {
  const commits = useUnpushed(place, repository)
  const [squashing, setSquashing] = useAtom(squashingAtom(place))
  const { busy } = useSlowAction(place)
  const isPossible = commits.length > 1 && squashing === null
  const setTall = useAtomSet(terminalTallAtom)
  const start = () => {
    // It would hide the form.
    setTall(false)
    setSquashing(commits[1] ? { oldest: commits[1].commit, written: null } : null)
  }
  useAppCommands(isPossible && !busy ? [{ id: 'git-Squash', run: start }] : [])
  if (!isPossible) return null
  return (
    <button type="button" disabled={busy} className={`ml-auto ${BUTTON}`} onClick={start}>
      Squash…
    </button>
  )
}

/** Marks the last commits, and makes one of them. */
export const Squash = ({ place, repository }: { readonly place: Place; readonly repository: Repository }) => {
  const commits = useUnpushed(place, repository)
  const [squashing, setSquashing] = useAtom(squashingAtom(place))
  const { busy, run } = useSlowAction(place)
  const undisturbed = useUndisturbed(place)
  const input = useRef<HTMLTextAreaElement>(null)
  useEffect(() => input.current?.focus(), [])
  // By the commit, as an agent can add others meanwhile. None when it was pushed.
  const count = commits.findIndex(({ commit }) => commit === squashing?.oldest) + 1
  const marked = commits.slice(0, count)
  const message =
    squashing?.written ??
    marked
      .map((commit) => commit.message)
      .reverse()
      .join('\n\n')
  const mark = (last: UnpushedCommit | undefined) =>
    setSquashing(last && squashing ? { ...squashing, oldest: last.commit } : null)
  const oldest = marked.at(-1)?.commit
  const isBlocked = busy || count < 2 || message.trim() === ''
  const squash = async () => {
    const tip = repository.commit
    if (isBlocked || !oldest || !tip || !(await undisturbed())) return
    run({ _tag: 'Squash', oldest, tip, message })
  }
  return (
    <form
      aria-label="Squash"
      className="flex flex-1 flex-col"
      onSubmit={(event) => {
        event.preventDefault()
        void squash()
      }}
    >
      <ul aria-label="Commits to squash" className="h-0 min-h-21 grow overflow-y-auto py-1">
        {commits.map(({ commit, subject }, index) => (
          <li key={commit}>
            <label className="flex h-7 items-center gap-2 px-3 hover:bg-panel">
              <input
                type="checkbox"
                className="accent-accent"
                checked={index < count}
                disabled={busy}
                // They have to be next to each other, up to the last one.
                onChange={() => mark(commits[Math.max(1, index < count ? index - 1 : index)])}
              />
              <span className={`min-w-0 flex-1 truncate ${index < count ? '' : 'text-muted'}`} title={subject}>
                {subject || 'No message'}
              </span>
              <span className="font-mono text-xs text-muted">{commit.slice(0, 7)}</span>
            </label>
          </li>
        ))}
      </ul>
      <div className="border-t border-line p-3">
        <textarea
          ref={input}
          aria-label="Message of the squashed commit"
          disabled={busy}
          className="field-sizing-content max-h-60 min-h-16 w-full resize-none rounded-lg border border-line bg-panel px-3 py-1.5"
          value={message}
          onChange={({ target }) => setSquashing(squashing && { ...squashing, written: target.value })}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return
            if (event.key === 'Escape') setSquashing(null)
            if (!isFinishKey(event)) return
            event.preventDefault()
            if (!event.repeat) void squash()
          }}
        />
        <div className="mt-1.5 flex justify-end gap-2">
          <button
            type="button"
            className="rounded-lg border border-line px-3 py-1 hover:bg-panel"
            onClick={() => setSquashing(null)}
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={isBlocked}
            title="Squash ⌘⏎"
            className="rounded-lg bg-accent px-3 py-1 text-bg disabled:opacity-40"
          >
            Squash {count}
          </button>
        </div>
      </div>
    </form>
  )
}
