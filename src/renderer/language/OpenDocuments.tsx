import { RegistryContext, useAtomValue } from '@effect/atom-react'
import { Effect, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { useContext, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import type { Place } from '../../shared/domain.ts'
import { Backend } from '../backend.ts'
import { folderAtom, isOpenAtom, unsavedAtom } from '../files/state.ts'
import { editorsOf } from '../files/twins.ts'
import { useRun } from '../terminal/state.ts'
import { type LanguageDocument, openDocument, openDocuments } from './documents.ts'
import { drawProblems } from './extension.ts'
import { startsAtom } from './state.ts'

/** Keeps a file open in its language servers for as long as it is here. Shows nothing. */
const OpenDocument = ({
  file,
  path,
  place,
}: {
  readonly place: Place
  readonly path: string
  readonly file: string
}) => {
  const registry = useContext(RegistryContext)
  const run = useRun()
  const news = useAtomValue(
    useMemo(
      () =>
        Backend.runtime.atom(
          Stream.unwrap(Backend.use((client) => Effect.succeed(client('OpenDocument', { place, path })))),
        ),
      [place, path],
    ),
  )
  const known = useRef<LanguageDocument | null>(null)
  useLayoutEffect(() => {
    const document = openDocument(registry, run, { place, path, file }, () => {
      for (const view of editorsOf(file)) drawProblems(file, view)
    })
    known.current = document
    openDocuments.set(file, document)
    return () => {
      document.close()
      if (openDocuments.get(file) === document) openDocuments.delete(file)
    }
  }, [registry, run, place, path, file])
  useEffect(() => {
    if (AsyncResult.isSuccess(news)) known.current?.receive(news.value)
    else if (AsyncResult.isFailure(news)) known.current?.end()
  }, [news])
  return null
}

const IfNeeded = (props: { readonly place: Place; readonly path: string; readonly shown: boolean }) => {
  const folder = useAtomValue(folderAtom(props.place))
  const file = `${folder}/${props.path}`
  const starts = useAtomValue(startsAtom(folder))
  const isOpen = useAtomValue(isOpenAtom(file))
  const unsaved = useAtomValue(unsavedAtom(file))
  if (!isOpen || !(props.shown || unsaved)) return null
  return <OpenDocument key={`${starts} ${file}`} place={props.place} path={props.path} file={file} />
}

/** The files whose text the language servers have to take from here: those on screen, and all with unsaved text. */
export const OpenDocuments = (props: {
  readonly place: Place
  readonly open: ReadonlyArray<string>
  readonly shown: ReadonlyArray<string>
}) =>
  props.open.map((path) => <IfNeeded key={path} place={props.place} path={path} shown={props.shown.includes(path)} />)
