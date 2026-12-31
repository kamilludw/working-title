import { RegistryContext, useAtomValue } from '@effect/atom-react'
import { Effect } from 'effect'
import { Atom } from 'effect/reactivity'
import { type ReactNode, useContext, useEffect, useMemo, useState } from 'react'
import type { Item, ItemId, ThreadId } from '../shared/domain.ts'
import { canShorten, cutTo, wordsIn } from '../shared/shorter.ts'
import { askToOpen } from './areas.ts'
import { useCall } from './call.ts'
import { StayContext } from './stay.ts'
import { placeAtom, targetAtom } from './ui.ts'
import { widenFences } from './widenFences.ts'

/** What is left of an answer: pieces by number, or null for all of it. Another is on its way while it `isCutting`. */
interface Cut {
  readonly kept: ReadonlyArray<number> | null
  readonly isCutting: boolean
}
const WHOLE: Cut = { kept: null, isCutting: false }
/** Not saved: after a restart the whole answer is back, which is what the agent knows. */
const cutAtom = Atom.family((_id: ItemId) => Atom.make(WHOLE).pipe(Atom.keepAlive))

const lastRow = () => [...document.querySelectorAll<HTMLElement>('[role=log] [data-key]')].at(-1)?.dataset.key
/** Tells later whether the user waits for it where they were: did nothing, didn't scroll, and nothing new came. */
const askToGo = () => {
  const mayOpen = askToOpen(lastRow)
  const scrolled = new AbortController()
  window.addEventListener('wheel', () => scrolled.abort(), { passive: true, signal: scrolled.signal })
  return () => {
    const mayGo = !scrolled.signal.aborted && mayOpen()
    scrolled.abort()
    return mayGo
  }
}

/** Has an agent choose what stays of an answer, or of what is left of it. */
const useCutShort = (threadId: ThreadId, id: ItemId, text: string) => {
  const atom = cutAtom(id)
  const cut = useAtomValue(atom)
  const place = useAtomValue(placeAtom)
  const registry = useContext(RegistryContext)
  const call = useCall()
  const run = async () => {
    if (place === null) return
    const before = { ...cut, isCutting: true }
    registry.set(atom, before)
    const mayGo = askToGo()
    const isDone = await call((client) =>
      client('ShortenAnswer', { place, text: widenFences(text), kept: cut.kept }).pipe(
        Effect.tap((kept) =>
          Effect.sync(() => {
            // The user has asked for all of it meanwhile.
            if (registry.get(atom) !== before) return
            registry.set(atom, { kept, isCutting: false })
            if (mayGo()) registry.set(targetAtom, { threadId, itemId: id, passing: true })
          }),
        ),
      ),
    )
    if (!isDone && registry.get(atom) === before) registry.set(atom, cut)
  }
  return { cut, run, showAll: () => registry.set(atom, WHOLE) }
}

const NONE = { id: '' as ItemId, text: '' }
/** For the palette: null when the last answer isn't done, is short already or was cut. */
export const useShortenLast = (threadId: ThreadId, items: ReadonlyArray<Item>) => {
  const last = items.findLast(({ content }) => content._tag === 'AgentMessage')
  const { id, text } =
    last?.content._tag === 'AgentMessage' && last.status !== 'running' ? { id: last.id, text: last.content.text } : NONE
  const { cut, run } = useCutShort(threadId, id, text)
  const isLong = useMemo(() => canShorten(widenFences(text)), [text])
  return isLong && cut === WHOLE ? run : null
}

/**
 * An answer as it is, or cut short with a line below that says so. A search that leads into it brings all of it back.
 * `looked`: how many did, null while none does.
 */
export const MaybeShort = (props: {
  readonly threadId: ThreadId
  readonly itemId: ItemId
  readonly text: string
  readonly looked: number | null
  readonly children: (text: string) => ReactNode
}) => {
  const { itemId, looked, text, threadId } = props
  const { cut, run, showAll } = useCutShort(threadId, itemId, text)
  const stay = useContext(StayContext)
  // Not in an effect: what is looked for has to be there before the transcript looks for it.
  const [before, setBefore] = useState<number | null>(null)
  const [opened, setOpened] = useState<Cut | null>(null)
  if (looked !== before) {
    setBefore(looked)
    if (looked !== null && looked > (before ?? -1)) setOpened(cut)
  }
  useEffect(() => {
    if (opened) showAll()
  }, [opened])
  const kept = opened === cut ? null : cut.kept
  const shown = useMemo(() => (kept === null ? text : cutTo(widenFences(text), kept)), [text, kept])
  const canGo = useMemo(() => kept !== null && canShorten(widenFences(text), kept), [text, kept])
  const button = 'hover:text-text'
  return (
    <>
      {props.children(shown)}
      {(kept !== null || cut.isCutting) && (
        // The app's words, which the search in a chat must not find.
        <div data-repeated className="mt-2 flex flex-wrap items-center gap-x-4 text-xs text-muted">
          <span role="status" className="flex-1 tabular-nums">
            {cut.isCutting ? 'Shortening…' : `${wordsIn(shown)} of ${wordsIn(text)} words`}
          </span>
          {canGo && !cut.isCutting && (
            <button type="button" className={button} onClick={() => void run()}>
              Shorter
            </button>
          )}
          {kept !== null && (
            <button
              type="button"
              className={button}
              onClick={() => {
                stay(true)
                showAll()
              }}
            >
              Show all
            </button>
          )}
        </div>
      )}
    </>
  )
}
