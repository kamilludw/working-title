import type { EditorState, TransactionSpec } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { RegistryContext, useAtomSet, useAtomValue } from '@effect/atom-react'
import { Effect, Option, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { type ReactNode, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { findConflicts } from '../shared/conflictMarks.ts'
import type { Place } from '../shared/domain.ts'
import { seenFrom } from '../shared/paths.ts'
import type { Conflict } from '../shared/rpc/conflicts.ts'
import type { ConflictSide } from '../shared/rpc/git.ts'
import { again } from './again.ts'
import { Backend } from './backend.ts'
import { messageOf, useCall } from './call.ts'
import { conflictMarks, goToNext, SIDE_COLORS, type Sides, takeAll } from './conflictEditor.ts'
import { shownConflictAtom } from './conflicts.ts'
import { loadLanguage } from './editor.ts'
import {
  baseOf,
  bufferOf,
  isUnsaved,
  keepMine,
  meet,
  saved,
  takeTheirs,
  withHelp,
  withLanguage,
} from './files/buffer.ts'
import { bringUp, bufferAtom, folderAtom, tabsAtom } from './files/state.ts'
import { allOpen } from './files/tabs.ts'
import { views } from './files/useBuffers.ts'
import { Icon, IconButton } from './Icon.tsx'
import { useGit, useRunning, useSlowAction } from './useGit.ts'

const BUTTON = 'rounded border border-line px-2 py-0.5 text-xs hover:bg-panel disabled:opacity-40'

type Marked = Omit<Extract<Conflict, { _tag: 'Text' }>, '_tag'>

/** How long the user has to rest before the text is saved. */
const REST = 400

/**
 * An editor that keeps its text in the file, marks and all. What somebody else writes there shows up, or waits for the
 * user when both changed it. Its buffer is that of the Files panel, so what can't be saved is still there afterwards.
 */
const useConflictEditor = (place: Place, prefix: string, path: string, disk: Marked, sides: Sides) => {
  const call = useCall()
  const registry = useContext(RegistryContext)
  const folder = useAtomValue(folderAtom(place))
  const local = seenFrom(prefix, path)
  const file = `${folder}/${local}`
  const buffer = bufferAtom(file)
  const parent = useRef<HTMLDivElement>(null)
  const [first] = useState(() => registry.get(buffer) ?? bufferOf(path, disk))
  const state = useAtomValue(buffer) ?? first
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const lastSave = useRef<Promise<unknown>>(Promise.resolve())
  /** While saving, what is read may be from before that. Afterwards its number tells. */
  const isSaving = useRef(false)
  const readMeanwhile = useRef<Marked | null>(null)
  const lastWrite = useRef(0)

  /** Also works without the view, for a last save after it is closed. */
  const change = (make: (state: EditorState) => TransactionSpec | null) => {
    const now = registry.get(buffer)
    const spec = now && make(now)
    if (!spec) return
    const view = views.get(file)
    if (view) view.dispatch(spec)
    else registry.set(buffer, now.update(spec).state)
  }
  const read = (now: Marked) => {
    if (now.writeNumber < lastWrite.current) return
    if (isSaving.current) readMeanwhile.current = now
    else change((state) => meet(state, now))
  }
  const write = async () => {
    clearTimeout(timer.current)
    const now = registry.get(buffer)
    if (now === null || !isUnsaved(now)) return true
    const { style, theirs, version } = baseOf(now)
    if (theirs || version === null) return false
    isSaving.current = true
    let refused: Marked | null = null
    await call((client) =>
      client('SaveConflict', { place, path, text: now.doc.toString(), version, style }).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            if (result._tag === 'Saved') {
              lastWrite.current = result.writeNumber
              change((state) => saved(state, now, result.version))
            } else if (result.now.content._tag === 'Text')
              refused = { ...result.now.content, writeNumber: result.now.writeNumber }
          }),
        ),
      ),
    )
    isSaving.current = false
    for (const now of [refused, readMeanwhile.current]) if (now) read(now)
    readMeanwhile.current = null
    const after = registry.get(buffer)
    return after === null || !isUnsaved(after)
  }
  /** Whether the file has everything now. One after the other, or the second would be refused. */
  const save = () => {
    const saving = lastSave.current.then(write)
    lastSave.current = saving
    return saving
  }
  const leave = async () => {
    const isSaved = await save()
    if (views.has(file)) return
    if (!isSaved) {
      // The conflict may be gone by now, so the Files panel has to show the text. It only has what is in its folder.
      if (!local.startsWith('../')) bringUp(registry, folder, local)
    } else if (!allOpen(registry.get(tabsAtom(folder))).includes(local)) registry.set(buffer, null)
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: made once for each file, and `read` follows the disk.
  useEffect(() => {
    if (!parent.current) return
    const editor = new EditorView({
      parent: parent.current,
      state: (registry.get(buffer) ?? first).update(withHelp(conflictMarks(sides))).state,
      dispatchTransactions: (transactions, editor) => {
        editor.update(transactions)
        registry.set(buffer, editor.state)
        if (!transactions.some(({ docChanged }) => docChanged)) return
        clearTimeout(timer.current)
        timer.current = setTimeout(save, REST)
      },
    })
    views.set(file, editor)
    registry.set(buffer, editor.state)
    read(disk)
    goToNext(editor)
    void loadLanguage(path).then(
      (language) => views.get(file) === editor && editor.dispatch(withLanguage(language)),
      () => {},
    )
    return () => {
      views.delete(file)
      editor.destroy()
      void leave()
    }
  }, [])
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when the disk has something new.
  useEffect(() => read(disk), [disk])

  return { parent, state, save, view: () => views.get(file) }
}

const TextConflict = (props: {
  readonly place: Place
  readonly prefix: string
  readonly path: string
  readonly disk: Marked
  readonly sides: Sides
  readonly onSolved: () => void
}) => {
  const { disk, onSolved, path, place, prefix, sides } = props
  const git = useGit(place)
  const { busy } = useSlowAction(place)
  const { parent, save, state, view } = useConflictEditor(place, prefix, path, disk, sides)
  const [solving, setSolving] = useState(false)
  const { conflicts, loose } = findConflicts(state.doc.toString())
  const { theirs } = baseOf(state)
  const left = conflicts.length
  const shorter = sides.incoming.length < sides.current.length ? 'incoming' : 'current'
  const onView = (run: (view: EditorView) => void) => {
    const editor = view()
    if (editor) run(editor)
  }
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
          {theirs.text !== null && (
            <button type="button" className={BUTTON} onClick={() => view()?.dispatch(takeTheirs(state, theirs))}>
              Load it
            </button>
          )}
          <button
            type="button"
            className={BUTTON}
            onClick={() => {
              view()?.dispatch(keepMine(theirs))
              void save()
            }}
          >
            Keep mine
          </button>
        </div>
      )}
      <div ref={parent} className="h-0 min-h-21 grow overflow-hidden" />
      <div className="flex min-h-11 flex-wrap items-center gap-2 border-t border-line px-3 py-2 text-xs">
        <span role="status" className="shrink-0 text-muted">
          {left > 0
            ? `${left} ${left === 1 ? 'conflict' : 'conflicts'}`
            : loose > 0
              ? 'Marks left'
              : 'No conflicts left'}
        </span>
        {left > 1 && (
          <>
            <IconButton icon="arrowDown" label="Next conflict" title="Next conflict" onClick={() => onView(goToNext)} />
            <div className="flex min-w-0 flex-[1_1_16rem] items-center gap-2">
              <span className="shrink-0 text-muted">Take all</span>
              {(['current', 'incoming'] as const).map((side) => (
                <button
                  key={side}
                  type="button"
                  title={sides[side]}
                  style={{ background: SIDE_COLORS[side] }}
                  className={`${BUTTON} truncate ${side === shorter ? 'max-w-[45%] shrink-0' : 'min-w-0'}`}
                  onClick={() => onView((view) => takeAll(view, side))}
                >
                  {sides[side]}
                </button>
              ))}
            </div>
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
  const isTaking = useRunning(place).some((action) => action._tag === 'TakeSide' && action.path === path)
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
            disabled={busy || isTaking}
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
  /** Of the repository. */
  readonly prefix: string
}) => {
  const { next, path, place, prefix, sides } = props
  const setShown = useAtomSet(shownConflictAtom(place))
  // A new one each time: what an earlier one read may be older than what was saved since.
  const result = useAtomValue(
    useMemo(
      () =>
        Backend.runtime.atom(
          again(Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchConflict', { place, path }))))),
        ),
      [place, path],
    ),
  )
  const back = useRef<HTMLButtonElement>(null)
  useEffect(() => back.current?.focus(), [])
  const conflict = Option.getOrNull(AsyncResult.value(result))
  const slash = path.lastIndexOf('/') + 1
  const of = { place, path, sides, onSolved: () => setShown(next) }
  return (
    <section aria-label={`Conflicts in ${path}`} className="flex flex-1 flex-col">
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
      {conflict?._tag === 'Text' && <TextConflict disk={conflict} prefix={prefix} {...of} />}
      {conflict?._tag === 'Sides' && <WholeFile has={conflict} {...of} />}
      {conflict?._tag === 'Submodule' && <Note>Check out the right commit in this submodule, then stage it</Note>}
      {conflict?._tag === 'Solved' && <Note>Solved</Note>}
    </section>
  )
}
