import { useAtomValue } from '@effect/atom-react'
import { Effect, Stream } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import { useEffect, useMemo, useRef } from 'react'
import type { Place } from '../../shared/domain.ts'
import { again } from '../again.ts'
import { Backend } from '../backend.ts'
import { messageOf } from '../call.ts'
import { DiffView } from '../DiffView.tsx'
import { IconButton } from '../Icon.tsx'
import { type Against, bufferAtom, folderAtom } from './state.ts'
import { nameOf } from './tabs.ts'

/** The other text and its name. The text is null when there is none. */
export const otherOf = (place: Place, folder: string, against: Against) => {
  switch (against._tag) {
    case 'Clipboard':
      return Atom.make(AsyncResult.success({ name: 'Clipboard', text: against.text }))
    case 'Disk':
    case 'File': {
      const { _tag, path } = against
      const onDisk = Backend.runtime.atom(
        again(Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchFile', { place, path }))))),
      )
      return Atom.make((get) => {
        // With what isn't saved, if it is open.
        const open = _tag === 'File' ? get(bufferAtom(`${folder}/${path}`)) : null
        return AsyncResult.map(get(onDisk), ({ content }) => ({
          name: _tag === 'File' ? path : 'On disk',
          text: open?.doc.toString() ?? (content._tag === 'Text' ? content.text : null),
        }))
      })
    }
    default:
      return Backend.runtime.atom(
        again(Stream.fromEffect(Backend.use((client) => client('ReadVersion', { place, of: against })))),
      )
  }
}

/** What an open file has that another text hasn't, and the other way round. Follows both. */
export const Compared = (props: {
  readonly place: Place
  readonly path: string
  readonly against: Against
  readonly onClose: () => void
}) => {
  const { against, onClose, path, place } = props
  const folder = useAtomValue(folderAtom(place))
  const other = useAtomValue(useMemo(() => otherOf(place, folder, against), [place, folder, against]))
  const text = useAtomValue(bufferAtom(`${folder}/${path}`))?.doc.toString() ?? ''
  const closeButton = useRef<HTMLSpanElement>(null)
  // What was used to get here may be gone, and the keyboard has to go on from somewhere.
  useEffect(() => closeButton.current?.querySelector('button')?.focus(), [against])
  const found = AsyncResult.isSuccess(other) ? other.value : null
  const note = AsyncResult.isFailure(other)
    ? messageOf(other.cause)
    : found?.text === null
      ? against._tag === 'File'
        ? `${found.name} has no text.`
        : `${found.name} has no text for this file.`
      : found?.text === text
        ? 'No differences'
        : null
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: only takes Escape from what is in it.
    <div
      className="flex min-h-0 flex-1 flex-col"
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return
        event.preventDefault()
        onClose()
      }}
    >
      <div className="flex h-8 shrink-0 items-center gap-3 border-b border-line pr-2 pl-3 text-xs">
        <span className="min-w-0 truncate text-bad" title={found?.name}>
          − {found?.name}
        </span>
        <span className="min-w-0 flex-1 truncate text-good" title={path}>
          + {nameOf(path)}
        </span>
        <span ref={closeButton} className="flex">
          <IconButton icon="close" label="Close the comparison" onClick={onClose} />
        </span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {note !== null ? (
          <p role="status" className="p-5 text-muted">
            {note}
          </p>
        ) : (
          found && <DiffView path={path} before={found.text} after={text} review={null} isFile={false} />
        )}
      </div>
    </div>
  )
}
