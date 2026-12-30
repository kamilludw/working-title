import { useEffect, useState } from 'react'
import type { ItemId } from '../shared/domain.ts'

/** Items that are open, also once they join a row, which draws them anew. */
const opened = new Set<ItemId>()
export const wasOpened = (id: ItemId) => opened.has(id)
/** For what is folded away with something open in it. */
export const forget = (of: ReadonlyArray<ItemId>) => {
  for (const id of of) opened.delete(id)
}

/** Whether an item is open, which is remembered. `isRevealed` opens it. The user can still close it. */
export const useOpen = (of: ReadonlyArray<ItemId>, isRevealed: boolean) => {
  const wanted = isRevealed || of.some((id) => opened.has(id))
  const [open, setOpen] = useState(wanted)
  const [revealed, setRevealed] = useState(wanted)
  // Not in an effect: what is in here has to be there before the transcript looks for the text in it.
  if (revealed !== wanted) {
    setRevealed(wanted)
    if (wanted) setOpen(true)
  }
  const remember = () => {
    if (of.length === 1) for (const id of of) opened.add(id)
  }
  // What a search opened stays open too.
  useEffect(() => {
    if (isRevealed) remember()
  }, [isRevealed])
  const toggle = (open: boolean) => {
    setOpen(open)
    if (open) remember()
    else forget(of)
  }
  return [open, toggle] as const
}
