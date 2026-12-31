import { useAtom } from '@effect/atom-react'
import { Cause, Effect } from 'effect'
import { Atom } from 'effect/reactivity'
import type { ReactNode } from 'react'
import { type Item, type ItemContent, ItemId, type ThreadId } from '../shared/domain.ts'
import { Backend } from './backend.ts'
import { messageOf } from './call.ts'
import { IconButton } from './Icon.tsx'

interface Asked {
  readonly step: ItemId
  readonly outcome: 'waiting' | { readonly did: ReadonlyArray<ItemContent> } | { readonly why: string }
}
/** The step of a chat that Claude was put back to last. Gone after a restart. */
const askedAtom = Atom.family((_: ThreadId) => Atom.make<Asked | null>(null).pipe(Atom.keepAlive))

const askAtom = Atom.family((threadId: ThreadId) =>
  Backend.runtime
    .fn((step: ItemId, get) => {
      const tell = (outcome: Asked['outcome']) => get.set(askedAtom(threadId), { step, outcome })
      tell('waiting')
      return Backend.use((client) => client('AskAgain', { threadId, step })).pipe(
        Effect.matchCause({
          onSuccess: (did) => tell({ did }),
          onFailure: (cause) => Cause.hasInterruptsOnly(cause) || tell({ why: messageOf(cause) }),
        }),
      )
    })
    .pipe(Atom.keepAlive),
)

/** Has Claude take a step once more. Null calls that off, and takes away what it did. */
export const onceMoreAtom = Atom.family((threadId: ThreadId) =>
  Atom.writable(
    (get) => get(askedAtom(threadId)),
    (ctx, step: ItemId | null) => {
      ctx.set(askAtom(threadId), step ?? Atom.Interrupt)
      if (step === null) ctx.set(askedAtom(threadId), null)
    },
  ),
)

/** Under the row that has the step: what Claude does there now. Whether that is right is for the user to say. */
export const OnceMoreHere = (props: {
  readonly steps: ReadonlyArray<ItemId>
  readonly threadId: ThreadId
  readonly show: (item: Item) => ReactNode
}) => {
  const [asked, ask] = useAtom(onceMoreAtom(props.threadId))
  if (asked === null || !props.steps.includes(asked.step)) return null
  const { outcome, step } = asked
  return (
    // The menu of the step above is not for these.
    <section aria-label="Once more" className="py-2" onContextMenu={(event) => event.stopPropagation()}>
      <div className="flex items-center gap-2">
        <p data-repeated role="status" className="min-w-0 flex-1 text-xs text-muted">
          {outcome === 'waiting'
            ? 'Asking Claude four times, with today’s instructions and notes…'
            : 'did' in outcome
              ? 'Asked again with today’s instructions and notes. None of it ran.'
              : outcome.why}
        </p>
        <IconButton icon="close" label="Close" onClick={() => ask(null)} />
      </div>
      {outcome !== 'waiting' && 'did' in outcome && (
        <ol className="space-y-1 pt-1">
          {outcome.did.map((content, at) => (
            <li key={at} className="flex items-start gap-2">
              <span className="w-3 shrink-0 py-1.5 text-xs text-muted">{at + 1}</span>
              <div className="min-w-0 flex-1">
                {content._tag === 'AgentMessage' ? (
                  <p className="border border-transparent px-3 py-1.5 text-xs" title={content.text}>
                    “{content.text.trim().split('\n', 1)[0]}”
                  </p>
                ) : (
                  props.show({
                    id: ItemId.make(`${step}/again/${at}`),
                    // The line above says that it didn't run, but this one would say “Changed”.
                    status: content._tag === 'FileChange' ? 'declined' : 'completed',
                    content,
                  })
                )}
              </div>
            </li>
          ))}
        </ol>
      )}
    </section>
  )
}
