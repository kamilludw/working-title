import { StateEffect, type TransactionSpec } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { useAtomSet, useAtomValue } from '@effect/atom-react'
import { Effect } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import type { Place } from '../shared/domain.ts'
import type { Conflict } from '../shared/rpc/conflicts.ts'
import type { ConflictSide } from '../shared/rpc/git.ts'
import { messageOf, useCall } from './call.ts'
import { conflictMarks, goToNext, type Sides, takeAll } from './conflictEditor.ts'
import { findConflicts } from './conflictMarks.ts'
import { conflictAtom, shownConflictAtom } from './conflicts.ts'
import { loadLanguage } from './editor.ts'
import {
  baseOf,
  bufferOf,
  type Disk,
  isUnsaved,
  keepMine,
  meet,
  saved,
  takeTheirs,
  withLanguage,
} from './files/buffer.ts'
import { Icon, IconButton } from './Icon.tsx'
import { useGit, useSlowAction } from './useGit.ts'

const BUTTON = 'rounded border border-line px-2 py-0.5 text-xs hover:bg-panel disabled:opacity-40'

/** How long the user has to rest before the text is saved. */
const REST = 400

/**
 * An editor that keeps its text in the file, marks and all, so that it is never only here. What somebody else writes
 * there shows up, or waits for the user when both changed it.
 */
const useConflictEditor = (place: Place, path: string, disk: Disk, sides: Sides) => {
  const call = useCall()
  const parent = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView>(null)
  const [state, setState] = useState(
    () => bufferOf(path, disk).update({ effects: StateEffect.appendConfig.of(conflictMarks(sides)) }).state,
  )
  /** Goes on without the view, for a last save after it is closed. */
  const latest = useRef(state)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const lastSave = useRef<Promise<unknown>>(Promise.resolve())
  /** While saving, what is read may be from before that. */
  const isSaving = useRef(false)
  const readMeanwhile = useRef<Disk | null>(null)

  const apply = (change: TransactionSpec | null) => {
    if (change === null) return
    if (view.current) view.current.dispatch(change)
    else latest.current = latest.current.update(change).state
  }
  const read = (now: Disk) => {
    if (isSaving.current) readMeanwhile.current = now
    else apply(meet(latest.current, now))
  }
  const write = async () => {
    clearTimeout(timer.current)
    const { doc } = latest.current
    const { theirs, version } = baseOf(latest.current)
    if (theirs || version === null) return false
    if (!isUnsaved(latest.current)) return true
    isSaving.current = true
    let isSaved = false
    await call((client) =>
      client('SaveConflict', { place, path, text: doc.toString(), version }).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            isSaved = result._tag === 'Saved'
            if (result._tag === 'Saved') apply(saved(doc, result.version))
            else if (result.now._tag === 'Text') readMeanwhile.current = result.now
          }),
        ),
      ),
    )
    isSaving.current = false
    if (readMeanwhile.current) read(readMeanwhile.current)
    readMeanwhile.current = null
    return isSaved && !isUnsaved(latest.current)
  }
  /** Whether the file has everything now. One after the other, or the second would be refused. */
  const save = () => {
    const saving = lastSave.current.then(write)
    lastSave.current = saving
    return saving
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: made once for each file, and `read` follows the disk.
  useEffect(() => {
    if (!parent.current) return
    const editor = new EditorView({
      parent: parent.current,
      state: latest.current,
      dispatchTransactions: (transactions, editor) => {
        editor.update(transactions)
        latest.current = editor.state
        setState(editor.state)
        if (!transactions.some(({ docChanged }) => docChanged)) return
        clearTimeout(timer.current)
        timer.current = setTimeout(save, REST)
      },
    })
    view.current = editor
    goToNext(editor)
    void loadLanguage(path).then(
      (language) => view.current === editor && editor.dispatch(withLanguage(language)),
      () => {},
    )
    return () => {
      view.current = null
      editor.destroy()
      void save()
    }
  }, [])
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when the disk has something new.
  useEffect(() => read(disk), [disk])

  return { parent, view, state, save }
}

const TextConflict = (props: {
  readonly place: Place
  readonly path: string
  readonly disk: Disk
  readonly sides: Sides
  readonly onSolved: () => void
}) => {
  const { disk, onSolved, path, place, sides } = props
  const git = useGit(place)
  const { busy } = useSlowAction(place)
  const { parent, save, state, view } = useConflictEditor(place, path, disk, sides)
  const [solving, setSolving] = useState(false)
  const { conflicts, loose } = findConflicts(state.doc.toString())
  const { theirs } = baseOf(state)
  const left = conflicts.length
  const solve = async () => {
    setSolving(true)
    if ((await save()) && (await git({ _tag: 'Stage', paths: [path] }))) onSolved()
    setSolving(false)
  }
  return (
    <>
      {theirs && (
        <div role="alert" className="flex items-center gap-2 border-b border-line bg-panel px-3 py-1.5 text-xs">
          <span className="flex-1 text-warn">The file changed meanwhile</span>
          <button type="button" className={BUTTON} onClick={() => view.current?.dispatch(takeTheirs(state, theirs))}>
            Load it
          </button>
          <button
            type="button"
            className={BUTTON}
            onClick={() => {
              view.current?.dispatch(keepMine(theirs))
              void save()
            }}
          >
            Keep mine
          </button>
        </div>
      )}
      <div ref={parent} className="min-h-0 flex-1 overflow-hidden" />
      <div className="flex min-h-11 items-center gap-2 border-t border-line px-3 py-2 text-xs">
        <span role="status" className="shrink-0 text-muted">
          {left > 0
            ? `${left} ${left === 1 ? 'conflict' : 'conflicts'}`
            : loose > 0
              ? 'Marks left'
              : 'No conflicts left'}
        </span>
        {left > 1 && (
          <>
            <IconButton
              icon="arrowDown"
              label="Next conflict"
              title="Next conflict"
              onClick={() => view.current && goToNext(view.current)}
            />
            <span className="shrink-0 text-muted">Take all</span>
            {(['current', 'incoming'] as const).map((side) => (
              <button
                key={side}
                type="button"
                title={sides[side]}
                className={`${BUTTON} min-w-0 truncate`}
                onClick={() => view.current && takeAll(view.current, side)}
              >
                {sides[side]}
              </button>
            ))}
          </>
        )}
        <button
          type="button"
          disabled={busy || solving || theirs !== null || left + loose > 0}
          className="ml-auto shrink-0 rounded-lg bg-accent px-3 py-1 text-sm text-bg disabled:opacity-40"
          onClick={solve}
        >
          Mark as solved
        </button>
      </div>
    </>
  )
}

/** For a file that can only be taken as a whole. */
const WholeFile = (props: {
  readonly place: Place
  readonly path: string
  readonly has: Extract<Conflict, { _tag: 'Sides' }>
  readonly sides: Sides
  readonly onSolved: () => void
}) => {
  const { has, onSolved, path, place, sides } = props
  const git = useGit(place)
  const { busy } = useSlowAction(place)
  const take = async (side: ConflictSide) => {
    if (await git({ _tag: 'TakeSide', path, side })) onSolved()
  }
  const gone = (['current', 'incoming'] as const).filter((side) => !has[side])
  const [deleter] = gone
  const choices: ReadonlyArray<readonly [ConflictSide, string]> =
    deleter === undefined
      ? [
          ['current', `Take ${sides.current}`],
          ['incoming', `Take ${sides.incoming}`],
        ]
      : gone.length === 2
        ? [['current', 'Delete the file']]
        : [
            [deleter === 'current' ? 'incoming' : 'current', 'Keep the file'],
            [deleter, 'Delete the file'],
          ]
  return (
    <div className="space-y-3 p-5 text-center">
      <p className="wrap-anywhere text-muted">
        {deleter === undefined
          ? 'Git can’t merge this kind of file'
          : `Deleted in ${gone.map((side) => sides[side]).join(' and ')}${gone.length === 1 ? `, changed in ${sides[deleter === 'current' ? 'incoming' : 'current']}` : ''}`}
      </p>
      <div className="flex flex-wrap justify-center gap-2">
        {choices.map(([side, name]) => (
          <button
            key={side}
            type="button"
            disabled={busy}
            className="max-w-full truncate rounded-lg border border-line px-3 py-1 hover:bg-panel disabled:opacity-40"
            onClick={() => void take(side)}
          >
            {name}
          </button>
        ))}
      </div>
    </div>
  )
}

const Note = ({ children }: { readonly children: ReactNode }) => (
  <p role="status" className="p-5 text-center text-muted">
    {children}
  </p>
)

/** One file with conflicts. `next` is the one to go to when this is solved. */
export const ConflictView = (props: {
  readonly place: Place
  readonly path: string
  readonly sides: Sides
  readonly next: string | null
}) => {
  const { next, path, place, sides } = props
  const setShown = useAtomSet(shownConflictAtom(place))
  const result = useAtomValue(conflictAtom({ place, path }))
  const back = useRef<HTMLButtonElement>(null)
  useEffect(() => back.current?.focus(), [])
  const conflict = AsyncResult.isSuccess(result) ? result.value : null
  const slash = path.lastIndexOf('/') + 1
  const of = { place, path, sides, onSolved: () => setShown(next) }
  return (
    <section aria-label={`Conflicts in ${path}`} className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-8 shrink-0 items-center border-b border-line px-3 text-xs">
        <button
          ref={back}
          type="button"
          aria-label="Back to the changes"
          className="flex min-w-0 items-center gap-1 text-muted hover:text-text"
          onClick={() => setShown(null)}
        >
          <Icon name="chevron" className="rotate-180" />
          <span className="shrink-0 text-text">{path.slice(slash)}</span>
          <span className="truncate">{path.slice(0, Math.max(0, slash - 1))}</span>
        </button>
      </div>
      {AsyncResult.isFailure(result) && <Note>{messageOf(result.cause)}</Note>}
      {conflict?._tag === 'Text' && <TextConflict disk={conflict} {...of} />}
      {conflict?._tag === 'Sides' && <WholeFile has={conflict} {...of} />}
      {conflict?._tag === 'Submodule' && <Note>Check out the right commit in this submodule, then stage it</Note>}
      {conflict?._tag === 'Solved' && <Note>Solved</Note>}
    </section>
  )
}
