import { useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { useState } from 'react'
import type { ImageId, ThreadId } from '../shared/domain.ts'
import { imageAtom } from './backend.ts'
import { Icon } from './Icon.tsx'
import { useModal } from './useModal.ts'

/** An image over the window. `scales` makes a small one as large as that too: only for what is sharp at any size. */
export const Enlarged = (props: { readonly src: string; readonly scales?: boolean; readonly onClose: () => void }) => {
  const { onClose, scales = false, src } = props
  const { close, dialog } = useModal(onClose)
  return (
    <dialog {...dialog} aria-label="Image" className="m-auto bg-transparent p-0 outline-none backdrop:bg-black/60">
      <button type="button" aria-label="Close" className="block cursor-zoom-out outline-none!" onClick={close}>
        <img
          src={src}
          alt=""
          className={`rounded-lg object-contain ${scales ? 'h-[92vh] w-[92vw] bg-bg p-6' : 'max-h-[92vh] max-w-[92vw] bg-panel'}`}
        />
      </button>
    </dialog>
  )
}

/** An image of a message, or one that the agent saw. A click enlarges it. */
export const Picture = (props: { readonly threadId: ThreadId; readonly id: ImageId; readonly className: string }) => {
  const result = useAtomValue(imageAtom({ threadId: props.threadId, id: props.id }))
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
        <img src={result.value} alt="" className={`bg-bg object-contain ${box}`} />
      </button>
      {large && <Enlarged src={result.value} onClose={() => setLarge(false)} />}
    </>
  )
}
