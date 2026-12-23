import { EditorView } from '@codemirror/view'
import { useAtomSet, useAtomValue } from '@effect/atom-react'
import { Effect, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import type { Place } from '../../shared/domain.ts'
import { Backend } from '../backend.ts'
import { messageOf } from '../call.ts'
import { useAppCommands } from '../commands.ts'
import { loadLanguage } from '../editor.ts'
import { Prose } from '../ItemView.tsx'
import { withLanguage } from './buffer.ts'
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

const Preview = ({ file, path }: { readonly file: string; readonly path: string }) => {
  const text = useAtomValue(bufferAtom(file))?.doc.toString() ?? ''
  if (/\.svg$/i.test(path))
    return <Picture url={`data:image/svg+xml,${encodeURIComponent(text)}`} name={nameOf(path)} />
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 [&_h1]:text-xl [&_h2]:text-lg">
      <LinkBase value={parentOf(path)}>
        <Prose>{text}</Prose>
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
