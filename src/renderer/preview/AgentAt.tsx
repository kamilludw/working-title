import { useAtomValue } from '@effect/atom-react'
import { Effect, Stream } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import { isActive, PROVIDER_NAMES, type ThreadId } from '../../shared/domain.ts'
import { Backend } from '../backend.ts'
import { openedThreadAtom } from '../ui.ts'

const agentPageAtom = Atom.family((threadId: ThreadId) =>
  Backend.runtime.atom(Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchAgentPage', { threadId }))))),
)

/** Says where the agent is while it uses its own page. What the user has open only changes when they go there. */
export const AgentAt = (props: { readonly threadId: ThreadId; readonly onVisit: (to: string) => void }) => {
  const result = useAtomValue(agentPageAtom(props.threadId))
  const thread = useAtomValue(openedThreadAtom)
  const url = AsyncResult.isSuccess(result) ? result.value : null
  if (url === null || thread?.id !== props.threadId || !isActive(thread.state)) return null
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
