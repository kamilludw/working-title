import { Effect, Option, Stream } from 'effect'
import { AccountId, type Place, UNSET } from '../../shared/domain.ts'
import { Rejected } from '../../shared/rejected.ts'
import { DraftRpc } from '../../shared/rpc/draft.ts'
import { Accounts } from '../Accounts.ts'
import { Drivers } from '../Driver.ts'
import type { Exec } from '../Exec.ts'
import { findRoot, readStatus } from '../git/changes.ts'
import { Threads } from '../Threads.ts'
import { readBranchChange, readCommit, readConventions, readTemplate } from './material.ts'
import { cheapest, clean, commitRequest, pullRequestRequest, splitTitle } from './prompt.ts'

/** Asks the agent of the chat for texts, apart from the chat itself. */
export const draftHandlers = Effect.gen(function* () {
  const threads = yield* Threads
  const accounts = yield* Accounts
  const drivers = yield* Drivers
  const services = yield* Effect.context<Exec>()

  const rootOf = Effect.fnUntraced(function* (place: Place) {
    const at = yield* findRoot(yield* threads.folderOf(place))
    return at?.root ?? (yield* new Rejected({ message: 'This folder is not in a git repository.' }))
  })

  const write = Effect.fnUntraced(function* (
    { projectId, threadId }: Place,
    request: { readonly instructions: string; readonly text: string },
  ) {
    const workspace = Option.getOrThrow(yield* Stream.runHead(threads.workspace))
    const usable = workspace.threads.filter(({ account }) => workspace.accounts.some(({ id }) => id === account))
    // Next to a project there is no chat: then its latest one says which agent the user works with.
    const chat = usable.find(({ id }) => id === threadId) ?? usable.find((thread) => thread.projectId === projectId)
    const account = yield* accounts.find(chat?.account ?? AccountId.make('claude'))
    const catalog = yield* threads.listModels(projectId, account.id)
    const settings = cheapest(account.provider, catalog, chat?.settings ?? UNSET)
    const answer = yield* drivers[account.provider].draft({ ...request, settings }, yield* accounts.home(account)).pipe(
      Effect.mapError(({ message }) => new Rejected({ message })),
      Effect.timeoutOrElse({
        duration: '2 minutes',
        orElse: () => new Rejected({ message: 'The agent took too long.' }),
      }),
    )
    return clean(answer) || (yield* new Rejected({ message: 'The agent wrote nothing.' }))
  })

  return DraftRpc.of({
    DraftCommitMessage: ({ all, amend, hint, place }) =>
      Effect.gen(function* () {
        const root = yield* rootOf(place)
        const change = yield* readCommit(root, amend, all)
        const { branch } = yield* readStatus(root)
        return yield* write(place, commitRequest(yield* readConventions(root, 'HEAD', branch), change, hint))
      }).pipe(Effect.provideContext(services)),
    DraftPullRequest: ({ base, hint, place }) =>
      Effect.gen(function* () {
        const root = yield* rootOf(place)
        const { change, commits, ref } = yield* readBranchChange(root, base)
        const { branch } = yield* readStatus(root)
        const conventions = yield* readConventions(root, ref, branch)
        const template = yield* readTemplate(root)
        return splitTitle(yield* write(place, pullRequestRequest(conventions, change, { commits, hint, template })))
      }).pipe(Effect.provideContext(services)),
  })
})
