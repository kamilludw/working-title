import { useAtomValue } from '@effect/atom-react'
import { Effect, Stream } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import { askedAt, type Item, isActive, isChecking, PROVIDER_NAMES, type Thread } from '../shared/domain.ts'
import type { SecondAnswer } from '../shared/rpc/care.ts'
import { answeredLast } from '../shared/secondAnswer.ts'
import { Backend, workspaceAtom } from './backend.ts'
import { useCall } from './call.ts'
import { useAppCommands } from './commands.ts'
import { WithPlace } from './LookBack.tsx'
import { otherAgent } from './secondOpinion.ts'

const watchedAtom = Backend.runtime
  .atom(Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchSecondAnswers', undefined)))))
  .pipe(Atom.keepAlive)
const NONE: ReadonlyArray<SecondAnswer> = []

const progressOf = ({ provider, state, worked }: Thread) => {
  const agent = PROVIDER_NAMES[provider]
  if (askedAt(state) !== null) return `${agent} needs your answer to go on with the same question`
  // A new one is idle for a moment.
  const works = isActive(state) || isChecking(state) || (state._tag === 'Idle' && worked === null)
  return works ? `${agent} is working on the same question…` : `${agent} stopped before it answered the same question`
}

/** Has the other agent answer the last question of a chat too, and says how far that is. */
export const SecondAnswerLine = ({
  items,
  thread,
}: {
  readonly items: ReadonlyArray<Item>
  readonly thread: Thread
}) => {
  const watched = AsyncResult.getOrElse(useAtomValue(watchedAtom), () => NONE)
  const workspace = useAtomValue(workspaceAtom)
  const call = useCall()
  const { id: threadId, provider, state } = thread
  const all = AsyncResult.isSuccess(workspace) ? workspace.value : null
  const answering = all?.threads.find(
    ({ archived, id }) => !archived && watched.some((it) => it.main === threadId && it.threadId === id),
  )
  const other = all && otherAgent(all, provider)
  const isOffered =
    other &&
    !answering &&
    provider !== 'local' &&
    !isActive(state) &&
    !isChecking(state) &&
    answeredLast(items) !== null
  useAppCommands(
    isOffered
      ? [
          {
            id: 'second-answer',
            title: `Ask ${PROVIDER_NAMES[other.account.provider]} too, without showing it this answer`,
            run: () =>
              void call((client) =>
                client('AskUnseen', { threadId, other: { accountId: other.account.id, settings: other.settings } }),
              ),
          },
        ]
      : [],
  )
  if (!answering) return null
  return (
    <section
      aria-label="Second answer"
      className="mx-auto w-full max-w-3xl pr-[25px] pb-2 pl-5 text-xs text-muted *:items-center"
    >
      <WithPlace place={{ threadId: answering.id, itemId: null }}>
        <p className="truncate">{progressOf(answering)}</p>
      </WithPlace>
    </section>
  )
}
