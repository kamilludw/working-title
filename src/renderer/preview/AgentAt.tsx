import { useAtomValue } from '@effect/atom-react'
import { Effect, Stream } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import { isActive, PROVIDER_NAMES, type ThreadId } from '../../shared/domain.ts'
import { PREVIEW_NAME } from '../../shared/transcript.ts'
import { Backend, transcriptAtom } from '../backend.ts'
import { openedThreadAtom } from '../ui.ts'

const agentPageAtom = Atom.family((threadId: ThreadId) =>
  Backend.runtime.atom(Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchAgentPage', { threadId }))))),
)

/** The page stays open between turns, in which the agent may never look at it. */
const isUsedAtom = Atom.family((threadId: ThreadId) =>
  Atom.make((get) => {
    const result = get(transcriptAtom(threadId))
    const items = AsyncResult.isSuccess(result) ? result.value.items : []
    const sent = items.findLastIndex(({ content }) => content._tag === 'UserMessage')
    return items.some(
      ({ content }, at) => at > sent && content._tag === 'Tool' && content.name.startsWith(PREVIEW_NAME),
    )
  }),
)

/** Says where the agent is while it uses its own page. What the user has open only changes when they go there. */
export const AgentAt = (props: { readonly threadId: ThreadId; readonly onVisit: (to: string) => void }) => {
  const result = useAtomValue(agentPageAtom(props.threadId))
  const isUsed = useAtomValue(isUsedAtom(props.threadId))
  const thread = useAtomValue(openedThreadAtom)
  const url = AsyncResult.isSuccess(result) ? result.value : null
  if (url === null || !isUsed || thread?.id !== props.threadId || !isActive(thread.state)) return null
  const { host = url, pathname = '' } = URL.parse(url) ?? {}
  const at = `${host}${pathname === '/' ? '' : pathname}`
  return (
    <div
      role="status"
      aria-label="Agent"
      className="flex shrink-0 items-center gap-2 border-b border-line px-5 py-1 text-xs text-muted"
    >
      <span className="min-w-0 flex-1 truncate" title={url}>
        {PROVIDER_NAMES[thread.provider]} is using {at}
      </span>
      <button type="button" className="rounded px-2 py-0.5 hover:text-text" onClick={() => props.onVisit(url)}>
        Go there
      </button>
    </div>
  )
}
