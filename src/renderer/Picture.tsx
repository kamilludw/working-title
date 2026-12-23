import { useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { useEffect, useRef, useState } from 'react'
import type { ImageId, ThreadId } from '../shared/domain.ts'
import { imageAtom } from './backend.ts'
import { Icon } from './Icon.tsx'

const Enlarged = ({ onClose, src }: { readonly src: string; readonly onClose: () => void }) => {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => dialog.current?.showModal(), [])
  return (
    <dialog
      ref={dialog}
      aria-label="Image"
      className="m-auto bg-transparent p-0 outline-none backdrop:bg-black/60"
      onClose={onClose}
    >
      <button
        type="button"
        aria-label="Close"
        className="block cursor-zoom-out outline-none!"
        onClick={() => dialog.current?.close()}
      >
        <img src={src} alt="" className="max-h-[92vh] max-w-[92vw] rounded-lg bg-panel object-contain" />
      </button>
    </dialog>
  )
}

/** An image of a message. A click enlarges it. */
export const Picture = (props: { readonly threadId: ThreadId; readonly id: ImageId; readonly className: string }) => {
  const result = useAtomValue(imageAtom(props.threadId)(props.id))
  const [large, setLarge] = useState(false)
  const box = `${props.className} rounded-lg border border-line`
  if (!AsyncResult.isSuccess(result))
    return (
      <span
        className={`grid place-items-center text-muted ${box}`}
        title={AsyncResult.isFailure(result) ? 'This image is no longer there.' : undefined}
      >
        <Icon name="image" />
      </span>
    )
  return (
    <>
      <button type="button" aria-label="Enlarge image" className="block cursor-zoom-in" onClick={() => setLarge(true)}>
        <img src={result.value} alt="" className={`object-cover ${box}`} />
      </button>
      {large && <Enlarged src={result.value} onClose={() => setLarge(false)} />}
    </>
  )
}
