import { useAtomValue } from '@effect/atom-react'
import { finishText, lengthOf } from './finish.ts'
import { nowAtom } from './now.ts'

/** When the newest turn ended, and how long it took if that was long. */
export const FinishLine = (props: { readonly from: number; readonly to: number }) => {
  const text = finishText(props, useAtomValue(nowAtom))
  return text && <p className="text-muted">{text}</p>
}

/** How long it has been working, once that is a minute. A screen reader would read out each change. */
export const Since = (props: { readonly from: number }) => {
  const length = useAtomValue(nowAtom) - props.from
  return length >= 60_000 && <span aria-hidden> {lengthOf(length)}</span>
}
