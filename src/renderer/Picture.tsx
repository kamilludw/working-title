import { RegistryContext, useAtom, useAtomValue } from '@effect/atom-react'
import { AsyncResult, Atom } from 'effect/reactivity'
import { useContext, useState } from 'react'
import type { ImageId, Item, ThreadId } from '../shared/domain.ts'
import { imageAtom, transcriptAtom } from './backend.ts'
import { Icon } from './Icon.tsx'
import { lastPicture, picturesWith } from './pictures.ts'
import { useModal } from './useModal.ts'

/** An image over the window. `scales` makes a small one as large as that too: only for what is sharp at any size. */
export const Enlarged = (props: {
  readonly src: string
  readonly scales?: boolean
  /** Which one it is of several, such as `4 of 5`, that the arrow keys go through. */
  readonly among?: { readonly place: string; readonly go: (step: 1 | -1) => void } | null
  readonly onClose: () => void
}) => {
  const { among, onClose, scales = false, src } = props
  const { close, dialog } = useModal(onClose)
  return (
    <dialog
      {...dialog}
      aria-label="Image"
      className="m-auto bg-transparent p-0 outline-none backdrop:bg-black/60"
      onKeyDown={({ key }) => {
        if (key === 'ArrowLeft') among?.go(-1)
        if (key === 'ArrowRight') among?.go(1)
      }}
    >
      <button type="button" aria-label="Close" className="block cursor-zoom-out outline-none!" onClick={close}>
        <img
          src={src}
          alt=""
          className={`rounded-lg object-contain ${scales ? 'h-[92vh] w-[92vw] bg-bg p-6' : 'max-h-[92vh] max-w-[92vw] bg-panel'}`}
        />
      </button>
      {among && (
        // Not in the flow, where it would move the image.
        <p
          role="status"
          className="pointer-events-none fixed inset-x-0 bottom-1.5 mx-auto w-fit rounded bg-panel px-2 text-xs leading-5 tabular-nums"
        >
          <span aria-hidden>← </span>
          {among.place}
          <span aria-hidden> →</span>
        </p>
      )}
    </dialog>
  )
}

type Seen = { readonly id: ImageId; readonly src: string }
/** Those that are still there, once that is known of all. Empty until then. */
const picturesAtom = Atom.family(
  ({ ids, threadId }: { readonly threadId: ThreadId; readonly ids: ReadonlyArray<ImageId> }) =>
    Atom.make((get): ReadonlyArray<Seen> => {
      const results = ids.map((id) => ({ id, result: get(imageAtom({ threadId, id })) }))
      if (results.some(({ result }) => AsyncResult.isInitial(result))) return []
      return results.flatMap(({ id, result }) => (AsyncResult.isSuccess(result) ? [{ id, src: result.value }] : []))
    }),
)

interface Enlarging {
  readonly threadId: ThreadId
  readonly ids: ReadonlyArray<ImageId>
  readonly first: Seen
}
/** Not kept where the small one is: that goes when the agent takes the next one. */
const enlargingAtom = Atom.make<Enlarging | null>(null).pipe(Atom.keepAlive)

const Gallery = ({ first, ids, onClose, threadId }: Enlarging & { readonly onClose: () => void }) => {
  const pictures = useAtomValue(picturesAtom({ threadId, ids }))
  const [shown, setShown] = useState(first)
  const at = pictures.findIndex(({ id }) => id === shown.id)
  const go = (step: 1 | -1) => setShown((now) => pictures[at + step] ?? now)
  return (
    <Enlarged
      src={shown.src}
      onClose={onClose}
      among={at >= 0 && pictures.length > 1 ? { place: `${at + 1} of ${pictures.length}`, go } : null}
    />
  )
}

/** The picture of a chat that is enlarged. Once in the window. */
export const EnlargedPicture = () => {
  const [enlarging, setEnlarging] = useAtom(enlargingAtom)
  return enlarging && <Gallery {...enlarging} onClose={() => setEnlarging(null)} />
}

/** Enlarges on a click, and leads to the others that the agent saw in the same turn. */
const Enlargeable = (props: { readonly threadId: ThreadId; readonly picture: Seen; readonly className: string }) => {
  const { picture, threadId } = props
  const registry = useContext(RegistryContext)
  const enlarge = () => {
    const chat = registry.get(transcriptAtom(threadId))
    const ids = AsyncResult.isSuccess(chat) ? picturesWith(chat.value.items, picture.id) : [picture.id]
    registry.set(enlargingAtom, { threadId, ids, first: picture })
  }
  return (
    <button type="button" aria-label="Enlarge image" className="block shrink-0 cursor-zoom-in" onClick={enlarge}>
      <img src={picture.src} alt="" className={`border border-line bg-bg object-contain ${props.className}`} />
    </button>
  )
}

/** An image of a message, or one that the agent saw. */
export const Picture = (props: { readonly threadId: ThreadId; readonly id: ImageId; readonly className: string }) => {
  const { id, threadId } = props
  const result = useAtomValue(imageAtom({ threadId, id }))
  const className = `${props.className} rounded-lg`
  return AsyncResult.isSuccess(result) ? (
    <Enlargeable threadId={threadId} picture={{ id, src: result.value }} className={className} />
  ) : (
    <span
      className={`grid place-items-center border border-line text-muted ${className}`}
      title={AsyncResult.isFailure(result) ? 'This image is no longer there.' : undefined}
    >
      <Icon name="image" />
    </span>
  )
}

const Small = ({ id, threadId }: { readonly threadId: ThreadId; readonly id: ImageId }) => {
  const result = useAtomValue(imageAtom({ threadId, id }))
  if (AsyncResult.isFailure(result)) return null
  // As high while it loads, so that a line that gets the next one stays as it is.
  if (!AsyncResult.isSuccess(result)) return <span className="h-10" />
  return <Enlargeable threadId={threadId} picture={{ id, src: result.value }} className="h-10 max-w-18 rounded" />
}
/** The last thing that the agent saw in these steps, small, for the line that they are folded into. */
export const LastPicture = (props: { readonly threadId: ThreadId; readonly items: ReadonlyArray<Item> }) => {
  const id = lastPicture(props.items)
  return (
    id && (
      // biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: only keeps a click from the line.
      <span
        className="ml-auto shrink-0"
        onClick={(event) => {
          event.preventDefault()
          event.stopPropagation()
        }}
      >
        <Small threadId={props.threadId} id={id} />
      </span>
    )
  )
}
