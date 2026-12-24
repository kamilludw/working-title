import { Effect } from 'effect'
import type { Place } from '../../shared/domain.ts'
import { Rejected } from '../../shared/rejected.ts'
import { DraftRpc } from '../../shared/rpc/draft.ts'
import type { Exec } from '../Exec.ts'
import { findRoot, readStatus } from '../git/changes.ts'
import { Threads } from '../Threads.ts'
import { readBranchChange, readCommit, readConventions, readRules, readTemplate } from './material.ts'
import { commitRequest, editRequest, newLinesIn, pullRequestRequest, refusalOf, splitTitle } from './prompt.ts'
import { makeWriter } from './write.ts'

/** Asks the agent of the chat for texts, apart from the chat itself. */
export const draftHandlers = Effect.gen(function* () {
  const threads = yield* Threads
  const services = yield* Effect.context<Exec>()

  const rootOf = Effect.fnUntraced(function* (place: Place) {
    const at = yield* findRoot(yield* threads.folderOf(place))
    return at?.root ?? (yield* new Rejected({ message: 'This folder is not in a git repository.' }))
  })

  const write = yield* makeWriter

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
    EditCode: Effect.fnUntraced(function* ({ place, ...edit }) {
      const refusal = refusalOf(edit)
      if (refusal !== null) return yield* new Rejected({ message: refusal })
      const rules = yield* readRules(yield* threads.folderOf(place))
      const answer = yield* write(place, editRequest(edit, rules), 'own')
      return newLinesIn(answer) ?? (yield* new Rejected({ message: answer.slice(0, 300) }))
    }),
  })
})
