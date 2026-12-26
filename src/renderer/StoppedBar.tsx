import { useAtomSet, useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import type { Place, ThreadId } from '../shared/domain.ts'
import type { Repository, Stopped } from '../shared/rpc/git.ts'
import { preferencesAtom } from './backend.ts'
import { partingOf } from './branches.ts'
import { useCall } from './call.ts'
import { useAppCommands } from './commands.ts'
import { askToSolve, OPERATIONS, sentenceOf, shownConflictAtom } from './conflicts.ts'
import { Icon, IconButton } from './Icon.tsx'
import { Segments } from './Switch.tsx'
import { isSame, useGit, useHandToChat, useRunning, useSlowAction } from './useGit.ts'

const BUTTON = 'shrink-0 rounded border border-line px-2 py-0.5 text-xs hover:bg-panel disabled:opacity-40'

const AskAgent = (props: { readonly threadId: ThreadId; readonly request: string }) => {
  const hand = useHandToChat()
  return (
    <button type="button" className={BUTTON} onClick={() => hand(props.threadId, props.request)}>
      Let the agent solve it
    </button>
  )
}

/** What git is in the middle of, and how to get out of it. */
export const StoppedBar = (props: {
  readonly place: Place
  readonly stopped: Stopped
  readonly repository: Repository
  /** Shows the files with conflicts. Null when they are shown. */
  readonly onShow: (() => void) | null
}) => {
  const { onShow, place, repository, stopped } = props
  const { busy, run } = useSlowAction(place)
  const { commit, kind, step } = stopped
  const { conflicts } = repository
  const operation = kind === 'apply' ? null : OPERATIONS[kind]
  const abort = async () => {
    if (operation && (await window.bridge.confirmAbort(operation))) run({ _tag: 'Abort' })
  }
  return (
    <section aria-label="In progress" className="shrink-0 border-b border-line bg-panel px-3 py-2">
      <p className="wrap-anywhere">
        {sentenceOf(stopped).map((part, index) =>
          index % 2 === 0 ? (
            part
          ) : (
            <b key={index} className="font-semibold">
              {part}
            </b>
          ),
        )}
        {step && (
          <span className="text-muted">
            {' '}
            {step.at} of {step.of}
          </span>
        )}
      </p>
      {commit && (
        <p className="truncate text-xs text-muted" title={commit.subject}>
          {commit.subject}
        </p>
      )}
      <div className="mt-1.5 flex flex-wrap items-center justify-end gap-2">
        {onShow && conflicts.length > 0 && (
          <button type="button" className={`${BUTTON} text-bad`} onClick={onShow}>
            Conflicts in {conflicts.length === 1 ? '1 file' : `${conflicts.length} files`}
          </button>
        )}
        {place.threadId && conflicts.length > 0 && (
          <AskAgent threadId={place.threadId} request={askToSolve(stopped, conflicts, repository.prefix)} />
        )}
        {operation && (
          <>
            <button type="button" disabled={busy} className={`${BUTTON} ml-auto`} onClick={abort}>
              Abort…
            </button>
            <button
              type="button"
              disabled={busy || conflicts.length > 0}
              title={conflicts.length > 0 ? 'Solve the conflicts first' : `Continue the ${operation}`}
              className="shrink-0 rounded border border-accent bg-accent px-2 py-0.5 text-xs text-bg disabled:opacity-40"
              onClick={() => run({ _tag: 'Continue' })}
            >
              Continue
            </button>
          </>
        )}
      </div>
    </section>
  )
}

/** The files with conflicts, before all others. */
export const ConflictList = ({ place, paths }: { readonly place: Place; readonly paths: ReadonlyArray<string> }) => {
  const setShown = useAtomSet(shownConflictAtom(place))
  const git = useGit(place)
  const running = useRunning(place)
  const { busy } = useSlowAction(place)
  if (paths.length === 0) return null
  return (
    <section aria-label="Conflicts">
      <div className="flex h-8 items-center gap-2 px-3">
        <h3 className="flex-1 text-xs font-semibold text-bad">Conflicts</h3>
        <span className="text-xs text-muted">{paths.length === 1 ? '1 file' : `${paths.length} files`}</span>
      </div>
      <ul>
        {paths.map((path) => {
          const slash = path.lastIndexOf('/') + 1
          const stage = { _tag: 'Stage', paths: [path] } as const
          return (
            <li key={path} data-row className="flex h-7 items-center pr-3 hover:bg-panel">
              <button
                type="button"
                title={path}
                className="flex h-full min-w-0 flex-1 items-center gap-2 pl-3 text-left"
                onClick={() => setShown(path)}
              >
                <Icon name="chevron" className="text-muted" />
                <span className="w-3 shrink-0 text-center font-mono text-xs font-semibold text-bad">!</span>
                <span className="flex min-w-0 flex-1 items-baseline gap-2">
                  <span className="max-w-full shrink-0 truncate">{path.slice(slash)}</span>
                  <span className="truncate text-xs text-muted">{path.slice(0, Math.max(0, slash - 1))}</span>
                </span>
              </button>
              <IconButton
                icon="plus"
                label={`Stage ${path}`}
                title="Solved: stage"
                disabled={busy}
                pending={running.some(isSame(stage))}
                onClick={() => void git(stage)}
              />
            </li>
          )
        })}
      </ul>
    </section>
  )
}

const WAYS = [
  { id: 'merge', name: 'Merge' },
  { id: 'rebase', name: 'Rebase' },
]
/** The way the user had it last in this project. */
const useWay = ({ projectId }: Place) => {
  const preferences = useAtomValue(preferencesAtom)
  const rebasing = AsyncResult.isSuccess(preferences) ? preferences.value.updating.rebase : null
  return { how: rebasing?.includes(projectId) ? 'rebase' : 'merge', rebasing } as const
}

/** Brings what is new in a branch into the one here. */
export const UpdateFrom = ({ place, from }: { readonly place: Place; readonly from: string }) => {
  const { busy, run } = useSlowAction(place)
  const { how, rebasing } = useWay(place)
  const call = useCall()
  const { projectId } = place
  const update = () => run({ _tag: 'Update', base: from, how })
  useAppCommands(busy ? [] : [{ id: 'git-Update', title: `Update from ${from}`, run: update }])
  const others = rebasing?.filter((id) => id !== projectId) ?? []
  return (
    <>
      <Segments
        label="How to update"
        options={WAYS}
        value={how}
        disabled={busy || rebasing === null}
        onChange={(id) =>
          void call((client) =>
            client('SetPreferences', {
              changes: { updating: { rebase: id === 'rebase' ? [...others, projectId] : others } },
            }),
          )
        }
      />
      <button type="button" disabled={busy} className={`${BUTTON} text-text`} onClick={update}>
        Update
      </button>
    </>
  )
}

/** For a branch that is behind its base. First it has to agree with its own copy on the server. */
export const UpdateBar = ({ place, repository }: { readonly place: Place; readonly repository: Repository }) => {
  const { base, branch, stopped, upstream } = repository
  const { how } = useWay(place)
  const isBehind =
    base !== null && base.behind > 0 && stopped === null && branch !== null && upstream?.from !== base.from
  if (!isBehind || partingOf(repository)?.update) return null
  // Those would get other hashes, so that pushing again needs force.
  const rewrites = how === 'rebase' && upstream !== null && base.ahead > upstream.ahead
  return (
    <div className="flex h-9 shrink-0 items-center gap-2 border-b border-line px-3 text-xs text-muted">
      <span
        className={`min-w-0 flex-1 truncate ${rewrites ? 'text-warn' : ''}`}
        title={`${base.behind} behind ${base.from}${rewrites ? '. Pushing after this needs force' : ''}`}
      >
        {rewrites ? 'Rebases pushed commits' : `${base.behind.toLocaleString('en')} behind ${base.from}`}
      </span>
      <UpdateFrom place={place} from={base.from} />
    </div>
  )
}
