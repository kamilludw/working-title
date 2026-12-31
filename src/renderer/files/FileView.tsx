import { setDiagnostics } from '@codemirror/lint'
import { EditorView } from '@codemirror/view'
import { RegistryContext, useAtom, useAtomSet, useAtomValue } from '@effect/atom-react'
import { Effect, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import {
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { Place } from '../../shared/domain.ts'
import { opensOutside } from '../../shared/rpc/files.ts'
import { isTestFile } from '../../shared/testFile.ts'
import { again } from '../again.ts'
import { Backend } from '../backend.ts'
import { errorAtom, messageOf, useCall } from '../call.ts'
import { loadLanguage } from '../editor.ts'
import { blamingAtom, useShowCommit } from '../history.ts'
import { Icon } from '../Icon.tsx'
import { openDocuments } from '../language/documents.ts'
import { languageHelp } from '../language/extension.ts'
import { LanguageBar } from '../language/LanguageBar.tsx'
import { Outside, type OutsideFile } from '../language/Outside.tsx'
import { useActions } from '../language/useActions.ts'
import { useProse } from '../language/useProse.tsx'
import { Prose } from '../Prose.tsx'
import { testGutter } from '../tests/gutter.ts'
import { allTests, testAt } from '../tests/testsIn.ts'
import { useRunTests } from '../tests/useRunTests.ts'
import { type Blaming, commitAt, withBlame } from './blame.ts'
import { baseOf, changeTo, textOf, withHelp, withLanguage, withWrap } from './buffer.ts'
import { Compared } from './Compared.tsx'
import { stepChange, toggleChange, withCommitted } from './changeMarks.ts'
import { EditBar } from './EditBar.tsx'
import { begin, editHere, end, type Here } from './editHere.ts'
import { LinkBase } from './FileLink.tsx'
import { partShown } from './find.ts'
import { ActiveHalf, useHalfCommands } from './half.ts'
import { headingsIn, isMarkdown } from './headings.ts'
import { openReadOnly } from './readOnly.ts'
import {
  bringOut,
  bufferAtom,
  comparedAtom,
  folderAtom,
  goToAtom,
  inHalf,
  isOpenAtom,
  isTable,
  kindOfText,
  previewAtom,
  theirsAtom,
  wrapAtom,
} from './state.ts'
import { TableView } from './TableView.tsx'
import { nameOf, parentOf, type Side } from './tabs.ts'
import { oneHistory, openEditor } from './twins.ts'
import { type Buffers, savers, views } from './useBuffers.ts'

/** Where the user was in each file when it was last on screen. By `inHalf`. */
const left = new Map<string, { readonly scrollTo: ReturnType<EditorView['scrollSnapshot']>; readonly cursor: number }>()
const leave = (view: EditorView, side: Side, file: string) =>
  left.set(inHalf(side, file), { scrollTo: view.scrollSnapshot(), cursor: view.state.selection.main.head })

/** Goes to the line that somebody wants to see. */
const useGoTo = (file: string, own: RefObject<EditorView | null>) => {
  const isActive = useContext(ActiveHalf)
  const [goTo, setGoTo] = useAtom(goToAtom)
  useEffect(() => {
    const view = own.current
    if (goTo?.file !== file || !isActive || !view) return
    setGoTo(null)
    if (goTo.line !== undefined) {
      const { from, to } = view.state.doc.line(Math.max(1, Math.min(goTo.line, view.state.doc.lines)))
      const at = Math.min(from + (goTo.column ?? 1) - 1, to)
      const part = (goTo.shown && partShown(view.state.doc, goTo.line, goTo.shown)) ?? { from: at, to: at }
      view.dispatch({
        selection: { anchor: part.from, head: part.to },
        effects: EditorView.scrollIntoView(part.from, { y: 'center' }),
      })
    }
    if (goTo.mayFocus()) view.focus()
  }, [file, isActive, own, goTo, setGoTo])
}

/** A text that can't be changed here. It follows the disk. */
const ReadOnlyText = ({
  file,
  path,
  side,
  text,
}: {
  readonly file: string
  readonly side: Side
  readonly path: string
  readonly text: string
}) => {
  const parent = useRef<HTMLDivElement>(null)
  const own = useRef<EditorView>(null)
  const first = useRef(text)
  first.current = text
  const isActive = useContext(ActiveHalf)
  useLayoutEffect(() => {
    if (!parent.current) return
    const { close, view } = openReadOnly(parent.current, path, first.current, left.get(inHalf(side, file)))
    own.current = view
    return () => {
      leave(view, side, file)
      if (views.get(file) === view) views.delete(file)
      own.current = null
      close()
    }
  }, [file, path, side])
  useLayoutEffect(() => {
    if (isActive && own.current) views.set(file, own.current)
  }, [file, isActive])
  useEffect(() => {
    const view = own.current
    if (view) view.dispatch(changeTo(view.state, text))
  }, [text])
  useGoTo(file, own)
  return <div ref={parent} className="min-h-0 flex-1" />
}

/** The editor of an open file. Its text lives in the file's buffer, so that nothing is lost when this goes away. */
const CodeEditor = (props: {
  readonly file: string
  readonly side: Side
  readonly path: string
  readonly place: Place
  readonly onDefinition: (at: number) => void
  /** Has the editor for as long as this is shown. */
  readonly own: RefObject<EditorView | null>
}) => {
  const { file, onDefinition, own, path, place, side } = props
  const registry = useContext(RegistryContext)
  const isActive = useContext(ActiveHalf)
  const parent = useRef<HTMLDivElement>(null)
  const buffer = useAtomValue(bufferAtom(file))
  const first = useRef(buffer)
  first.current = buffer
  const { prose, showProse } = useProse(useCallback(() => own.current ?? undefined, [own]))
  const runTests = useRunTests(place)
  const setError = useAtomSet(errorAtom)
  const [wraps, setWraps] = useAtom(wrapAtom)
  const kind = kindOfText(path)
  const [here, setHere] = useState<Here | null>(null)
  const wishBox = useRef<HTMLInputElement>(null)

  useLayoutEffect(() => {
    if (!parent.current || !first.current) return
    const scrollTo = left.get(inHalf(side, file))?.scrollTo
    const { close, view } = openEditor(
      file,
      { state: first.current, parent: parent.current, ...(scrollTo && { scrollTo }) },
      // A closed file stays closed, whatever its editor still does.
      (state) => registry.get(bufferAtom(file)) !== null && registry.set(bufferAtom(file), state),
    )
    own.current = view
    // What was known before may be about another text by now.
    const help = languageHelp(file, { showProse, goToDefinition: onDefinition })
    view.dispatch(withHelp([oneHistory(file), help, testGutter(path, runTests), editHere(setHere)]))
    view.dispatch(end)
    setHere(null)
    view.dispatch(setDiagnostics(view.state, []))
    // It may have been turned off while another file was shown.
    if (!registry.get(blamingAtom)) view.dispatch(withBlame(null))
    openDocuments.get(file)?.shown()
    void loadLanguage(file).then(
      (language) => own.current === view && view.dispatch(withLanguage(language)),
      // Plain text will do.
      () => {},
    )
    return () => {
      leave(view, side, file)
      own.current = null
      close()
    }
  }, [file, path, side, own, registry, showProse, onDefinition, runTests])
  useLayoutEffect(() => {
    if (isActive && own.current) views.set(file, own.current)
  }, [file, isActive, own])
  useLayoutEffect(() => {
    own.current?.dispatch(withWrap(wraps[kind]))
  }, [own, wraps, kind])

  useGoTo(file, own)

  const inView = (work: (view: EditorView) => unknown) => () => void (own.current && work(own.current))
  useHalfCommands([
    { id: 'next-change', showsEditor: true, run: inView((view) => stepChange(view, 1)) },
    { id: 'previous-change', showsEditor: true, run: inView((view) => stepChange(view, -1)) },
    { id: 'show-change', showsEditor: true, run: inView(toggleChange) },
    {
      id: 'edit-here',
      showsEditor: true,
      run: inView((view) => {
        // While it is read-only, the agent works on the lines that are marked.
        if (!wishBox.current?.readOnly) view.dispatch(begin(view.state))
        wishBox.current?.focus()
      }),
    },
    { id: 'wrap-lines', showsEditor: true, run: () => setWraps({ ...wraps, [kind]: !wraps[kind] }) },
    ...(isTestFile(path)
      ? [
          { id: 'run-file-tests' as const, run: inView(({ state }) => runTests(allTests(state, path))) },
          {
            id: 'run-test' as const,
            run: inView(({ state }) => {
              const found = testAt(state, path)
              if (found) void runTests(found)
              else setError('There is no test at the cursor.')
            }),
          },
        ]
      : []),
  ])

  return (
    <>
      <div ref={parent} className="min-h-0 flex-1" />
      {here && <EditBar input={wishBox} own={own} place={place} path={path} file={file} side={side} here={here} />}
      {prose}
    </>
  )
}

interface InEditor {
  readonly own: RefObject<EditorView | null>
  readonly path: string
  readonly place: Place
}

/** Keeps the marks of an open file about the last commit, whoever makes that. */
const Committed = ({ own, path, place }: InEditor) => {
  const result = useAtomValue(
    useMemo(
      () =>
        Backend.runtime.atom(
          again(Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchCommitted', { place, path }))))),
        ),
      [place, path],
    ),
  )
  useEffect(() => {
    // Until it is known, what was there before is less wrong.
    if (AsyncResult.isInitial(result)) return
    const text = AsyncResult.isSuccess(result) ? result.value : null
    own.current?.dispatch(withCommitted(text === null ? null : textOf(text)))
  }, [own, result])
  return null
}

/** Keeps who changed each line next to an open file, for as long as this is shown. */
const Blame = ({ file, own, path, place }: InEditor & { readonly file: string }) => {
  const result = useAtomValue(
    useMemo(
      () =>
        Backend.runtime.atom(
          again(Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchBlame', { place, path }))))),
        ),
      [place, path],
    ),
  )
  const buffer = useAtomValue(bufferAtom(file))
  const setError = useAtomSet(errorAtom)
  const show = useShowCommit(place)
  const latest = useRef(show)
  latest.current = show
  const blame = AsyncResult.isSuccess(result) ? result.value : null
  const base = buffer && baseOf(buffer)
  // It says who wrote what is on disk. Until the editor has that text too, what was there before is less wrong.
  const text = blame && base?.version === blame.version ? base.text : null
  const onPick: Blaming['onPick'] = ({ commit, path: earlier }) => latest.current(commit, { path, earlier })
  useEffect(() => {
    const view = own.current
    if (view && blame && text) view.dispatch(withBlame({ blame, text, now: view.state.doc, onPick }))
  }, [own, blame, text])
  useEffect(
    () => () => {
      own.current?.dispatch(withBlame(null))
    },
    [own],
  )
  const problem = AsyncResult.isFailure(result) ? messageOf(result.cause) : null
  useEffect(() => {
    if (problem === null) return
    setError(problem)
    return () => setError((now) => (now === problem ? null : now))
  }, [problem, setError])
  useHalfCommands([
    {
      id: 'blame-line',
      run: () => {
        const found = own.current && commitAt(own.current.state)
        if (found) onPick(found)
      },
    },
  ])
  return null
}

const Preview = ({ file, path }: { readonly file: string; readonly path: string }) => {
  // Later than the keys that are typed in the other half, and not again when only the cursor moves there.
  const doc = useDeferredValue(useAtomValue(bufferAtom(file))?.doc)
  return <Drawn file={file} path={path} text={useMemo(() => doc?.toString() ?? '', [doc])} />
}

const Drawn = ({ file, path, text }: { readonly file: string; readonly path: string; readonly text: string }) => {
  const prose = useMemo(() => <Prose text={text} />, [text])
  const box = useRef<HTMLDivElement>(null)
  const isActive = useContext(ActiveHalf)
  const [goTo, setGoTo] = useAtom(goToAtom)
  useEffect(() => {
    if (goTo?.file !== file || !isActive) return
    const { line, mayFocus } = goTo
    setGoTo(null)
    if (mayFocus()) box.current?.focus({ preventScroll: true })
    if (line === undefined || !isMarkdown(path)) return
    void headingsIn(text).then((headings) => {
      const at = headings.findLastIndex((heading) => heading.line <= line)
      const drawn = box.current?.querySelectorAll(':is(h1, h2, h3, h4, h5, h6):not(#footnote-label)')
      // What is before the text can be drawn as headings too, but is not among them. Nor is that of the footnotes.
      drawn?.[drawn.length - headings.length + at]?.scrollIntoView({ block: 'start' })
    })
  }, [file, goTo, isActive, path, setGoTo, text])
  const isPicture = /\.svg$/i.test(path)
  return (
    // Has the focus itself, so that keys go to this half.
    <div ref={box} tabIndex={-1} className="flex min-h-0 flex-1 flex-col outline-none!">
      {isTable(path) ? (
        <TableView path={path} text={text} />
      ) : isPicture ? (
        <Picture url={`data:image/svg+xml,${encodeURIComponent(text)}`} name={nameOf(path)} />
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 [&_h1]:text-xl [&_h2]:text-lg">
          <LinkBase value={parentOf(path)}>{prose}</LinkBase>
        </div>
      )}
    </div>
  )
}

const Picture = ({ name, url }: { readonly url: string; readonly name: string }) => (
  <div className="grid min-h-0 flex-1 place-items-center overflow-auto p-5">
    <img src={url} alt={name} className="max-h-full max-w-full" />
  </div>
)

const Note = ({ children }: { readonly children: ReactNode }) => (
  <p role="status" className="p-5 text-muted">
    {children}
  </p>
)

/** Why there is nothing to see, and where it can be seen. */
const Elsewhere = ({ path, place, why }: { readonly place: Place; readonly path: string; readonly why: string }) => {
  const call = useCall()
  const [title, request] = opensOutside(path)
    ? (['Open in the default app', 'OpenOutside'] as const)
    : (['Reveal in Finder', 'RevealFile'] as const)
  return (
    <div className="space-y-3 p-5 text-muted">
      <p role="status">{why}</p>
      <button
        type="button"
        className="flex items-center gap-1.5 rounded border border-line px-2 py-1 text-xs text-text hover:bg-panel"
        onClick={() => void call((client) => client(request, { place, path }))}
      >
        <Icon name="external" />
        {title}
      </button>
    </div>
  )
}

/** An open file in one half of the editor. */
export const FileView = (props: {
  readonly place: Place
  readonly path: string
  readonly side: Side
  readonly buffers: Buffers
}) => {
  const { buffers, path, place, side } = props
  const registry = useContext(RegistryContext)
  const folder = useAtomValue(folderAtom(place))
  const file = `${folder}/${path}`
  const own = useRef<EditorView>(null)
  // A new one each time: what an earlier one read may be older than what was saved since.
  const disk = useAtomValue(
    useMemo(
      () =>
        Backend.runtime.atom(
          again(Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchFile', { place, path }))))),
        ),
      [place, path],
    ),
  )
  const now = AsyncResult.isSuccess(disk) ? disk.value : null
  const content = now?.content
  const isOpen = useAtomValue(isOpenAtom(file))
  const theirs = useAtomValue(theirsAtom(file))
  const preview = useAtomValue(previewAtom(inHalf(side, file)))
  const [against, setAgainst] = useAtom(comparedAtom(inHalf(side, file)))
  const blaming = useAtomValue(blamingAtom)
  useEffect(() => {
    if (now) buffers.read(path, now)
  }, [now, buffers, path])
  const [outside, setOutside] = useState<OutsideFile | null>(null)
  const [goTo, setGoTo] = useAtom(goToAtom)
  // Somebody wants to see this file itself.
  useEffect(() => {
    if (goTo?.file === file) setOutside(null)
  }, [goTo, file])
  const actions = useActions(place, path, buffers, setOutside)
  const save = async () => {
    // The file says what is in the way.
    if (!(await actions.save())) bringOut(registry, folder, path)
  }
  useHalfCommands([{ id: 'save-file', run: () => void save() }])
  useEffect(() => {
    const half = inHalf(side, file)
    savers.set(half, actions.save)
    return () => void savers.delete(half)
  }, [side, file, actions])

  const missing = theirs?.text === null && theirs.why === null
  /** Why the file is no text any more. */
  const why = theirs?.text === null ? theirs.why : null
  if (isOpen)
    return (
      <>
        {theirs && (
          <div role="alert" className="flex items-center gap-3 border-b border-line bg-panel px-3 py-1 text-xs">
            <span className="flex-1 text-warn">
              {missing ? 'Deleted on disk' : `Changed on disk${why === null ? '' : `: ${why}`}`}
            </span>
            {theirs.text !== null && (
              <button type="button" className="hover:underline" onClick={() => setAgainst({ _tag: 'Disk', path })}>
                Compare
              </button>
            )}
            <button type="button" className="hover:underline" onClick={() => buffers.takeTheirs(path)}>
              {/* Only Reload can be undone. */}
              {missing ? 'Close' : why === null ? 'Reload' : 'Discard mine'}
            </button>
            {/* What is there instead can't be written over. */}
            {why === null && (
              <button type="button" className="hover:underline" onClick={() => buffers.keepMine(path)}>
                Keep mine
              </button>
            )}
          </div>
        )}
        {against ? (
          <Compared place={place} path={path} against={against} onClose={() => setAgainst(null)} />
        ) : outside ? (
          <Outside
            label="Definition"
            place={place}
            file={outside}
            onClose={() => setGoTo({ file, line: undefined, column: undefined })}
          />
        ) : preview ? (
          <Preview file={file} path={path} />
        ) : (
          <>
            <CodeEditor
              key={file}
              file={file}
              side={side}
              path={path}
              place={place}
              own={own}
              onDefinition={actions.goToDefinition}
            />
            {/* After the editor, which has to be there first. */}
            <Committed key={`committed ${file}`} own={own} path={path} place={place} />
            {blaming && <Blame key={`blame ${file}`} file={file} own={own} path={path} place={place} />}
            <LanguageBar place={place} path={path} actions={actions} />
          </>
        )}
      </>
    )
  if (AsyncResult.isFailure(disk)) return <Note>{messageOf(disk.cause)}</Note>
  switch (content?._tag) {
    case 'Image':
      return <Picture url={content.url} name={nameOf(path)} />
    case 'ReadOnly':
      return (
        <>
          <p role="status" className="border-b border-line px-3 py-1 text-xs text-muted">
            {content.why}
          </p>
          {preview ? (
            <Drawn key={file} file={file} path={path} text={content.text} />
          ) : (
            <ReadOnlyText key={file} file={file} side={side} path={path} text={content.text} />
          )}
        </>
      )
    case 'Unreadable':
      return <Elsewhere place={place} path={path} why={content.why} />
    case 'Missing':
      return <Note>This file is not there.</Note>
    default:
      return null
  }
}
