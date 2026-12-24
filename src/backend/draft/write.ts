import { Effect, Option, Stream } from 'effect'
import { AccountId, type Place, UNSET } from '../../shared/domain.ts'
import { Rejected } from '../../shared/rejected.ts'
import { Accounts } from '../Accounts.ts'
import { Drivers } from '../Driver.ts'
import { Threads } from '../Threads.ts'
import { cheapest, clean, type DraftOf, quickest } from './prompt.ts'

/** Has the agent of a chat write a text, apart from the chat itself. */
export const makeWriter = Effect.gen(function* () {
  const threads = yield* Threads
  const accounts = yield* Accounts
  const drivers = yield* Drivers

  return Effect.fnUntraced(function* (
    { projectId, threadId }: Place,
    request: DraftOf,
    model: 'cheapest' | 'own' = 'cheapest',
  ) {
    const workspace = Option.getOrThrow(yield* Stream.runHead(threads.workspace))
    const usable = workspace.threads.filter(({ account }) => workspace.accounts.some(({ id }) => id === account))
    // Next to a project there is no chat: then its latest one says which agent the user works with.
    const chat = usable.find(({ id }) => id === threadId) ?? usable.find((thread) => thread.projectId === projectId)
    const account = yield* accounts.find(chat?.account ?? AccountId.make('claude'))
    const catalog = yield* threads.listModels(projectId, account.id)
    const chosen = chat?.settings ?? UNSET
    const settings = model === 'own' ? quickest(catalog, chosen) : cheapest(account.provider, catalog, chosen)
    const answer = yield* drivers[account.provider].draft({ ...request, settings }, yield* accounts.home(account)).pipe(
      Effect.mapError(({ message }) => new Rejected({ message })),
      Effect.timeoutOrElse({
        duration: '2 minutes',
        orElse: () => new Rejected({ message: 'The agent took too long. Try again, or write it yourself.' }),
      }),
    )
    return (
      clean(answer) || (yield* new Rejected({ message: 'The agent wrote nothing. Try again, or write it yourself.' }))
    )
  })
})
