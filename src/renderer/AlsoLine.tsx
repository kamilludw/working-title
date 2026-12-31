import { RegistryContext, useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { Fragment, useContext } from 'react'
import { requestIn } from '../shared/asked.ts'
import type { ItemId, ThreadId } from '../shared/domain.ts'
import { itemsAfter } from '../shared/transcript.ts'
import { alsoIn } from './also.ts'
import { transcriptAtom } from './backend.ts'
import { revealChatAtom, targetAtom } from './ui.ts'

/**
 * What the agents of a chat did that no list of changes can show. `top`: the folder that the lists are of. `turn`: the
 * message that the list of the last turn goes back to, which can be an earlier one, if git knows.
 */
export const AlsoLine = (props: {
  readonly threadId: ThreadId
  readonly top: string
  readonly isTurn: boolean
  readonly turn: ItemId | null
}) => {
  const { isTurn, threadId, top, turn } = props
  const registry = useContext(RegistryContext)
  const result = useAtomValue(transcriptAtom(threadId))
  const items = AsyncResult.isSuccess(result) ? result.value.items : []
  const all = alsoIn(isTurn ? itemsAfter(items, turn ?? requestIn(items)) : items, top)
  if (all.length === 0) return null
  return (
    <p
      title="What is known for sure. Scripts can do more."
      className="shrink-0 border-b border-line px-3 py-1.5 text-xs wrap-anywhere text-muted"
    >
      Also:{' '}
      {all.map(({ after, before, links }, index) => {
        const comma = index < all.length - 1 ? ', ' : ''
        return (
          <Fragment key={`${before} ${links[0]?.at}`}>
            {before && `${before} `}
            {links.map(({ about, at, text }, index) => {
              const left = links.length - 1 - index
              return (
                <Fragment key={text}>
                  {/* A comma could begin a line otherwise. */}
                  <span className="whitespace-nowrap">
                    <button
                      type="button"
                      title={about || undefined}
                      className="max-w-full whitespace-normal text-left hover:text-text"
                      onClick={() => {
                        registry.set(targetAtom, { threadId, itemId: at })
                        registry.set(revealChatAtom, undefined)
                      }}
                    >
                      {text}
                    </button>
                    {left > 1 ? ',' : left === 0 && !after && comma.trim()}
                  </span>
                  {left === 1 ? ' and ' : ' '}
                </Fragment>
              )
            })}
            {after && `${after}${comma}`}
          </Fragment>
        )
      })}
    </p>
  )
}
