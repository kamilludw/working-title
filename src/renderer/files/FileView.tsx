import { EditorView } from '@codemirror/view'
import { useAtomSet, useAtomValue } from '@effect/atom-react'
import { Effect, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import type { Place } from '../../shared/domain.ts'
import { Backend } from '../backend.ts'
import { errorAtom, messageOf } from '../call.ts'
import { useAppCommands } from '../commands.ts'
import { loadLanguage } from '../editor.ts'
import { blamingAtom, useShowCommit } from '../history.ts'
import { Prose } from '../Prose.tsx'
import { type Blaming, commitAt, withBlame } from './blame.ts'
import { baseOf, withLanguage } from './buffer.ts'
import { LinkBase } from './FileLink.tsx'
import { bufferAtom, folderAtom, goToAtom, isOpenAtom, previewAtom, theirsAtom } from './state.ts'
import { nameOf, parentOf } from './tabs.ts'
import { type Buffers, views } from './useBuffers.ts'

/** Where each file was scrolled to when it was last on screen. */
const scrolled = new Map<string, ReturnType<EditorView['scrollSnapshot']>>()

/** The editor of an open file. Its text lives in the file's buffer, so that nothing is lost when this goes away. */
const CodeEditor = ({ file }: { readonly file: string }) => {
  const parent = useRef<HTMLDivElement>(null)
  const buffer = useAtomValue(bufferAtom(file))
  const setBuffer = useAtomSet(bufferAtom(file))
  const goTo = useAtomValue(goToAtom)
  const setGoTo = useAtomSet(goToAtom)
  const first = useRef(buffer)
  first.current = buffer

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
  }, [file, setBuffer])

  useEffect(() => {
    const view = views.get(file)
    if (goTo?.file !== file || !view) return
    setGoTo(null)
    if (goTo.line !== undefined) {
      const { from } = view.state.doc.line(Math.max(1, Math.min(goTo.line, view.state.doc.lines)))
      view.dispatch({ selection: { anchor: from }, effects: EditorView.scrollIntoView(from, { y: 'center' }) })
    }
    view.focus()
  }, [file, goTo, setGoTo])

  return <div ref={parent} className="min-h-0 flex-1" />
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
  useAppCommands([{ id: 'save-file', title: 'Save file', keys: '⌘S', run: () => void buffers.save(path) }])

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
        {preview ? <Preview file={file} path={path} /> : <CodeEditor key={file} file={file} />}
        {/* After the editor, which has to be there first. */}
        {blaming && !preview && <Blame key={`blame ${file}`} file={file} path={path} place={place} />}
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
