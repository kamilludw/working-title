import { randomUUID } from 'node:crypto'
import { Effect, SubscriptionRef } from 'effect'
import { isRule } from '../shared/neverRun.ts'
import { Rejected } from '../shared/rejected.ts'
import { NeverRuleId, NeverRunRpc } from '../shared/rpc/neverRun.ts'
import { Store } from './Store.ts'
import { Threads } from './Threads.ts'

/** What answers `NeverRunRpc`. */
export const neverRunHandlers = Effect.gen(function* () {
  const store = yield* Store
  const threads = yield* Threads
  const rules = yield* SubscriptionRef.make(yield* store.neverRules)
  const reload = Effect.flatMap(store.neverRules, (all) => SubscriptionRef.set(rules, all))
  return NeverRunRpc.of({
    WatchNeverRules: () => SubscriptionRef.changes(rules),
    SaveNeverRule: Effect.fnUntraced(function* ({ id, projectId, ...typed }) {
      const [command, instead] = [typed.command.trim(), typed.instead.trim()]
      if (!isRule(command))
        return yield* new Rejected({ message: 'Write one command, such as “git push” or “git push --force”.' })
      if (projectId !== null) yield* threads.findProject(projectId)
      yield* store.saveNeverRule({ id: id ?? NeverRuleId.make(randomUUID()), projectId, command, instead })
      yield* reload
    }),
    DeleteNeverRule: ({ id }) => Effect.andThen(store.deleteNeverRule(id), reload),
  })
})
