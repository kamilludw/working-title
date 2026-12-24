import { setDiagnostics } from '@codemirror/lint'
import { EditorView } from '@codemirror/view'
import { useAtom, useAtomSet, useAtomValue } from '@effect/atom-react'
import { Effect, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import type { Place } from '../../shared/domain.ts'
import { Backend } from '../backend.ts'
import { errorAtom, messageOf } from '../call.ts'
import { declareCommands, useAppCommands } from '../commands.ts'
import { loadLanguage } from '../editor.ts'
import { blamingAtom, useShowCommit } from '../history.ts'
import { openDocuments } from '../language/documents.ts'
import { languageHelp } from '../language/extension.ts'
import { LanguageBar } from '../language/LanguageBar.tsx'
import { useActions } from '../language/useActions.ts'
import { useProse } from '../language/useProse.tsx'
import { Prose } from '../Prose.tsx'
import { testGutter } from '../tests/gutter.ts'
import { allTests, isTestFile, testAt } from '../tests/testsIn.ts'
import { useRunTests } from '../tests/useRunTests.ts'
import { type Blaming, commitAt, withBlame } from './blame.ts'
import { baseOf, textOf, withHelp, withLanguage, withWrap } from './buffer.ts'
import { stepChange, toggleChange, withCommitted } from './changeMarks.ts'
import { LinkBase } from './FileLink.tsx'
import { bufferAtom, folderAtom, goToAtom, isOpenAtom, kindOfText, previewAtom, theirsAtom, wrapAtom } from './state.ts'
import { nameOf, parentOf } from './tabs.ts'
import { type Buffers, views } from './useBuffers.ts'

const COMMANDS = declareCommands('Files', {
  'save-file': { title: 'Save file', keys: '⌘S' },
  'next-change': { title: 'Next change', keys: '⌥F5' },
  'previous-change': { title: 'Previous change', keys: '⇧⌥F5' },
  // Not ⌥Z, which types a letter on some keyboards.
  'wrap-lines': { title: 'Word wrap', keys: '⌘⌥Z' },
  'run-file-tests': { title: 'Run this file’s tests', keys: '⌘⌥T' },
})

/** Where each file was scrolled to when it was last on screen. */
const scrolled = new Map<string, ReturnType<EditorView['scrollSnapshot']>>()

/** The editor of an open file. Its text lives in the file's buffer, so that nothing is lost when this goes away. */
const CodeEditor = (props: {
  readonly file: string
  readonly path: string
  readonly place: Place
  readonly onDefinition: (at: number) => void
}) => {
  const { file, onDefinition, path, place } = props
  const parent = useRef<HTMLDivElement>(null)
  const buffer = useAtomValue(bufferAtom(file))
  const setBuffer = useAtomSet(bufferAtom(file))
  const goTo = useAtomValue(goToAtom)
  const setGoTo = useAtomSet(goToAtom)
  const first = useRef(buffer)
  first.current = buffer
  const { prose, showProse } = useProse(useCallback(() => views.get(file), [file]))
  const runTests = useRunTests(place)
  const setError = useAtomSet(errorAtom)
  const [wraps, setWraps] = useAtom(wrapAtom)
  const kind = kindOfText(path)

  useLayoutEffect(() => {
    if (!parent.current || !first.current) return
    const scrollTo = scrolled.get(file)
    const view = new EditorView({
      state: first.current,
      parent: parent.current,
      ...(scrollTo && { scrollTo }),
      dispatchTransactions: (transactions, view) => {
        view.update(transactions)
        setBuffer(view.state)
      },
    })
    views.set(file, view)
    // What was known before may be about another text by now.
    const help = languageHelp(file, { showProse, goToDefinition: onDefinition })
    view.dispatch(withHelp([help, testGutter(path, runTests)]))
    view.dispatch(setDiagnostics(view.state, []))
    openDocuments.get(file)?.shown()
    void loadLanguage(file).then(
      (language) => views.get(file) === view && view.dispatch(withLanguage(language)),
      // Plain text will do.
      () => {},
    )
    return () => {
      scrolled.set(file, view.scrollSnapshot())
      views.delete(file)
      view.destroy()
    }
  }, [file, path, setBuffer, showProse, onDefinition, runTests])
  useLayoutEffect(() => {
    views.get(file)?.dispatch(withWrap(wraps[kind]))
  }, [file, wraps, kind])

  useEffect(() => {
    const view = views.get(file)
    if (goTo?.file !== file || !view) return
    setGoTo(null)
    if (goTo.line !== undefined) {
      const { from, to } = view.state.doc.line(Math.max(1, Math.min(goTo.line, view.state.doc.lines)))
      const at = Math.min(from + (goTo.column ?? 1) - 1, to)
      view.dispatch({ selection: { anchor: at }, effects: EditorView.scrollIntoView(at, { y: 'center' }) })
    }
    view.focus()
  }, [file, goTo, setGoTo])

  const inView = (work: (view: EditorView) => unknown) => () => {
    const view = views.get(file)
    if (view) work(view)
  }
  useAppCommands([
    { ...COMMANDS['next-change'], run: inView((view) => stepChange(view, 1)) },
    { ...COMMANDS['previous-change'], run: inView((view) => stepChange(view, -1)) },
    { id: 'show-change', title: 'Show what this line was before', run: inView(toggleChange) },
    { ...COMMANDS['wrap-lines'], run: () => setWraps({ ...wraps, [kind]: !wraps[kind] }) },
    ...(isTestFile(path)
      ? [
          { ...COMMANDS['run-file-tests'], run: inView(({ state }) => runTests(allTests(state, path))) },
          {
            id: 'run-test',
            title: 'Run the test at the cursor',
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
      {prose}
    </>
  )
}

/** Keeps the marks of an open file about the last commit, whoever makes that. */
const Committed = ({ file, path, place }: { readonly file: string; readonly path: string; readonly place: Place }) => {
  const result = useAtomValue(
    useMemo(
      () =>
        Backend.runtime.atom(
          Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchCommitted', { place, path })))),
        ),
      [place, path],
    ),
  )
  useEffect(() => {
    // Until it is known, what was there before is less wrong.
    if (AsyncResult.isInitial(result)) return
    const text = AsyncResult.isSuccess(result) ? result.value : null
    views.get(file)?.dispatch(withCommitted(text === null ? null : textOf(text)))
  }, [file, result])
  return null
}

/** Keeps who changed each line next to an open file, for as long as this is shown. */
const Blame = ({ file, path, place }: { readonly file: string; readonly path: string; readonly place: Place }) => {
  const result = useAtomValue(
    useMemo(
      () =>
        Backend.runtime.atom(
          Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchBlame', { place, path })))),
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
  const onPick: Blaming['onPick'] = ({ commit, path }) => latest.current(commit, path)
  useEffect(() => {
    const view = views.get(file)
    if (view && blame && text) view.dispatch(withBlame({ blame, text, now: view.state.doc, onPick }))
  }, [file, blame, text])
  useEffect(
    () => () => {
      views.get(file)?.dispatch(withBlame(null))
    },
    [file],
  )
  const problem = AsyncResult.isFailure(result) ? messageOf(result.cause) : null
  useEffect(() => {
    if (problem !== null) setError(problem)
  }, [problem, setError])
  useAppCommands([
    {
      id: 'blame-line',
      title: 'Show the commit of this line',
      run: () => {
        const view = views.get(file)
        const found = view && commitAt(view.state)
        if (found) onPick(found)
      },
    },
  ])
  return null
}

const Preview = ({ file, path }: { readonly file: string; readonly path: string }) => {
  const text = useAtomValue(bufferAtom(file))?.doc.toString() ?? ''
  if (/\.svg$/i.test(path))
    return <Picture url={`data:image/svg+xml,${encodeURIComponent(text)}`} name={nameOf(path)} />
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 [&_h1]:text-xl [&_h2]:text-lg">
      <LinkBase value={parentOf(path)}>
        <Prose text={text} />
      </LinkBase>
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

export const FileView = (props: { readonly place: Place; readonly path: string; readonly buffers: Buffers }) => {
  const { buffers, path, place } = props
  const file = `${useAtomValue(folderAtom(place))}/${path}`
  // A new one each time: what an earlier one read may be older than what was saved since.
  const disk = useAtomValue(
    useMemo(
      () =>
        Backend.runtime.atom(
          Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchFile', { place, path })))),
        ),
      [place, path],
    ),
  )
  const content = AsyncResult.isSuccess(disk) ? disk.value : null
  const isOpen = useAtomValue(isOpenAtom(file))
  const theirs = useAtomValue(theirsAtom(file))
  const preview = useAtomValue(previewAtom(file))
  const blaming = useAtomValue(blamingAtom)
  useEffect(() => {
    if (content) buffers.read(path, content)
  }, [content, buffers, path])
  useAppCommands([{ ...COMMANDS['save-file'], run: () => void buffers.save(path) }])

  const actions = useActions(place, path, buffers)

  const missing = theirs?.version === null
  if (isOpen)
    return (
      <>
        {theirs && (
          <div role="alert" className="flex items-center gap-3 border-b border-line bg-panel px-3 py-1 text-xs">
            <span className="flex-1 text-warn">{missing ? 'Deleted on disk' : 'Changed on disk'}</span>
            <button type="button" className="hover:underline" onClick={() => buffers.takeTheirs(path)}>
              {missing ? 'Close' : 'Reload'}
            </button>
            <button type="button" className="hover:underline" onClick={() => buffers.keepMine(path)}>
              Keep mine
            </button>
          </div>
        )}
        {preview ? (
          <Preview file={file} path={path} />
        ) : (
          <>
            <CodeEditor key={file} file={file} path={path} place={place} onDefinition={actions.goToDefinition} />
            {/* After the editor, which has to be there first. */}
            <Committed key={`committed ${file}`} file={file} path={path} place={place} />
            {blaming && <Blame key={`blame ${file}`} file={file} path={path} place={place} />}
            <LanguageBar place={place} path={path} actions={actions} />
          </>
        )}
      </>
    )
  if (AsyncResult.isFailure(disk)) return <Note>{messageOf(disk.cause)}</Note>
  switch (content?._tag) {
    case 'Image':
      return <Picture url={content.url} name={nameOf(path)} />
    case 'Unreadable':
      return <Note>{content.why}</Note>
    case 'Missing':
      return <Note>This file is not there.</Note>
    default:
      return null
  }
}
