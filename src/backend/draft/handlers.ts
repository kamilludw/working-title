import { Effect, Option, Stream } from 'effect'
import type { Place, ThreadId } from '../../shared/domain.ts'
import { toMarkdown, withoutExamples } from '../../shared/markdown.ts'
import { Rejected } from '../../shared/rejected.ts'
import { DraftRpc } from '../../shared/rpc/draft.ts'
import { chosenIn, numberedText } from '../../shared/shorter.ts'
import type { Exec } from '../Exec.ts'
import { makeForPullRequest } from '../examples/forPullRequest.ts'
import { readStatus, requireRoot } from '../git/changes.ts'
import { Threads } from '../Threads.ts'
import { attemptIn, undoneAttempt } from './attempt.ts'
import { readBranchChange, readCommit, readConventions, readRules, readTemplate } from './material.ts'
import {
  attemptRequest,
  commitRequest,
  editRequest,
  newLinesIn,
  pullRequestRequest,
  refusalOf,
  shorterRequest,
  splitTitle,
} from './prompt.ts'
import { makeWriter } from './write.ts'

/** Asks the agent of the chat for texts, apart from the chat itself. */
export const draftHandlers = Effect.gen(function* () {
  const threads = yield* Threads
  const services = yield* Effect.context<Exec>()

  const rootOf = (place: Place) => Effect.flatMap(threads.folderOf(place), requireRoot)

  const write = yield* makeWriter
  const forPullRequest = yield* makeForPullRequest
  /** Nothing when they can't run: the text matters more. It never asks, as all of them ran before. */
  const examplesOf = (id: ThreadId, began: string) =>
    forPullRequest(id, [], began).pipe(
      Effect.map((it) => (it !== null && typeof it === 'object' && 'text' in it ? it.text : '')),
      Effect.timeoutOrElse({ duration: '75 seconds', orElse: () => Effect.succeed('') }),
      Effect.catch(({ message }) => Effect.as(Effect.logWarning('no examples for a pull request', message), '')),
    )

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
        const { change, commits, ref, start } = yield* readBranchChange(root, base)
        const { branch } = yield* readStatus(root)
        const conventions = yield* readConventions(root, ref, branch)
        const template = yield* readTemplate(root)
        const request = pullRequestRequest(conventions, change, { commits, hint: withoutExamples(hint), template })
        const [text, examples] = yield* Effect.all(
          [write(place, request), place.threadId === null ? Effect.succeed('') : examplesOf(place.threadId, start)],
          { concurrency: 2 },
        )
        const { body, title } = splitTitle(text)
        return { title, body: [body, examples].filter((part) => part !== '').join('\n\n') }
      }).pipe(Effect.provideContext(services)),
    DescribeAttempt: Effect.fnUntraced(function* ({ itemId, threadId }) {
      const { projectId, title } = yield* threads.findThread(threadId)
      const first = Option.getOrNull(yield* Stream.runHead(threads.watch(threadId)))
      const tried = first?._tag === 'Snapshot' ? undoneAttempt(first.items, itemId) : null
      if (tried === null) return null
      const chat = toMarkdown({ title, items: tried }, { full: false })
      return attemptIn(yield* write({ projectId, threadId }, attemptRequest(chat)))
    }),
    ShortenAnswer: Effect.fnUntraced(function* ({ kept, place, text }) {
      const answer = yield* write(place, shorterRequest(numberedText(text, kept))).pipe(
        Effect.mapError(({ message }) => new Rejected({ message: `Nothing was cut. ${message}` })),
      )
      return (
        chosenIn(answer, text, kept) ??
        (yield* new Rejected({ message: 'Nothing was cut: the agent didn’t say what matters most.' }))
      )
    }),
    EditCode: Effect.fnUntraced(function* ({ place, ...edit }) {
      const refusal = refusalOf(edit)
      if (refusal !== null) return yield* new Rejected({ message: refusal })
      const rules = yield* readRules(yield* threads.folderOf(place))
      const answer = yield* write(place, editRequest(edit, rules), 'own')
      return newLinesIn(answer) ?? (yield* new Rejected({ message: answer.slice(0, 300) }))
    }),
  })
})
