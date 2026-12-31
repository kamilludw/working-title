import { randomUUID } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Context, Effect, Layer, Queue, type Scope, Semaphore, Stream, SubscriptionRef } from 'effect'
import {
  type Account,
  AccountId,
  type AccountStatus,
  type HostedProvider,
  type PlanUse,
  type SignInStep,
} from '../shared/domain.ts'
import { Rejected } from '../shared/rejected.ts'
import { nameFrom } from '../shared/rpc.ts'
import { Drivers, type Home, type ProviderError, type ResetAttempt, type ResetOutcome } from './Driver.ts'
import { Store } from './Store.ts'

const rejected = (error: ProviderError) => new Rejected({ message: error.message })

/**
 * The accounts of each agent: the user's own, and up to one added. Nothing here knows about threads, so signing in and
 * removing go through `Threads`, which first makes sure that none is using the account.
 */
export class Accounts extends Context.Service<
  Accounts,
  {
    readonly changes: Stream.Stream<ReadonlyArray<Account>>
    readonly all: Effect.Effect<ReadonlyArray<Account>>
    readonly find: (id: AccountId) => Effect.Effect<Account, Rejected>
    /** Creates the folder, which has to be there before an agent starts. */
    readonly home: (account: Account) => Effect.Effect<Home>
    readonly add: (provider: HostedProvider) => Effect.Effect<Account, Rejected>
    readonly rename: (id: AccountId, name: string) => Effect.Effect<void, Rejected>
    readonly status: (id: AccountId) => Effect.Effect<AccountStatus, Rejected>
    readonly usage: (id: AccountId) => Effect.Effect<PlanUse, Rejected>
    readonly useReset: (id: AccountId, attempt: ResetAttempt) => Effect.Effect<ResetOutcome, Rejected>
    /** Nothing happens before the stream runs. Another sign-in has to wait until the scope closes. */
    readonly signIn: (id: AccountId) => Effect.Effect<Stream.Stream<SignInStep, Rejected>, Rejected, Scope.Scope>
    readonly submitCode: (id: AccountId, code: string) => Effect.Effect<void, Rejected>
    /** Signs it out first, so that no login is left behind. */
    readonly remove: (id: AccountId) => Effect.Effect<void, Rejected>
  }
>()('hearthside/backend/Accounts') {
  static readonly layer = (folder: string) =>
    Layer.effect(
      Accounts,
      Effect.gen(function* () {
        const store = yield* Store
        const drivers = yield* Drivers
        const accounts = yield* SubscriptionRef.make(yield* store.accounts)
        const changing = yield* Semaphore.make(1)
        /** One at a time: the agents wait for the browser on a fixed port. */
        let signingIn: { readonly id: AccountId; readonly codes: Queue.Queue<string> } | null = null

        const all = SubscriptionRef.get(accounts)
        const find = Effect.fnUntraced(function* (id: AccountId) {
          const account = (yield* all).find((other) => other.id === id)
          return account ?? (yield* new Rejected({ message: 'This account was removed. Pick another one.' }))
        })
        const folderOf = (id: AccountId) => join(folder, id)
        const makeFolder = (id: AccountId) =>
          Effect.promise(async () => {
            await mkdir(folderOf(id), { recursive: true, mode: 0o700 })
            return folderOf(id)
          })
        const findAdded = Effect.fnUntraced(function* (id: AccountId) {
          const account = yield* find(id)
          if (account.kind === 'own')
            return yield* new Rejected({ message: 'This is your own login. Change it in a terminal.' })
          return { ...account, home: yield* makeFolder(id) }
        })
        const home = ({ id, kind }: Account): Effect.Effect<Home> =>
          kind === 'own' ? Effect.succeed(null) : makeFolder(id)
        const status = Effect.fn('Accounts.status')(function* (id: AccountId) {
          const account = yield* find(id)
          return yield* Effect.mapError(drivers[account.provider].status(yield* home(account)), rejected)
        })

        return Accounts.of({
          changes: SubscriptionRef.changes(accounts),
          all,
          find,
          home,
          status,
          usage: Effect.fn('Accounts.usage')(function* (id) {
            const account = yield* find(id)
            return yield* Effect.mapError(drivers[account.provider].usage(yield* home(account)), rejected)
          }),
          useReset: Effect.fn('Accounts.useReset')(function* (id, attempt) {
            const account = yield* find(id)
            const { useReset } = drivers[account.provider]
            return useReset ? yield* Effect.mapError(useReset(attempt, yield* home(account)), rejected) : 'noCredit'
          }),

          add: Effect.fn('Accounts.add')(function* (provider) {
            const [own, ...rest] = (yield* all).filter((account) => account.provider === provider)
            if (rest.length > 0) return yield* new Rejected({ message: 'An agent can have two accounts.' })
            const account: Account = {
              id: AccountId.make(randomUUID()),
              provider,
              kind: 'added',
              name: own?.name === 'Work' ? 'Personal' : 'Work',
            }
            yield* store.addAccount(account)
            yield* SubscriptionRef.update(accounts, (list) => [...list, account])
            return account
          }, changing.withPermit),

          rename: Effect.fn('Accounts.rename')(function* (id, input) {
            const name = yield* nameFrom(input)
            const { provider } = yield* find(id)
            const isTaken = (yield* all).some(
              (other) =>
                other.id !== id && other.provider === provider && other.name.toLowerCase() === name.toLowerCase(),
            )
            if (isTaken) return yield* new Rejected({ message: `The other account is already called ${name}.` })
            yield* store.renameAccount(id, name)
            yield* SubscriptionRef.update(accounts, (list) =>
              list.map((account) => (account.id === id ? { ...account, name } : account)),
            )
          }, changing.withPermit),

          signIn: Effect.fn('Accounts.signIn')(function* (id) {
            const { home, provider } = yield* findAdded(id)
            const codes = yield* Queue.make<string>()
            yield* Effect.acquireRelease(
              Effect.suspend(() => {
                if (signingIn) return new Rejected({ message: 'Finish or cancel the other sign-in first.' })
                signingIn = { id, codes }
                return Effect.void
              }),
              () => Effect.sync(() => (signingIn = null)),
            )
            const check = Effect.flatMap(status(id), ({ _tag }) =>
              _tag === 'SignedIn' ? Effect.void : new Rejected({ message: 'Still not signed in. Try again.' }),
            )
            return drivers[provider]
              .signIn(home, Stream.fromQueue(codes))
              .pipe(Stream.mapError(rejected), Stream.concat(Stream.fromEffectDrain(check)))
          }),

          submitCode: (id, code) =>
            Effect.suspend(() =>
              signingIn?.id === id
                ? Effect.asVoid(Queue.offer(signingIn.codes, code.trim()))
                : new Rejected({ message: 'This sign-in is no longer running.' }),
            ),

          remove: Effect.fn('Accounts.remove')(function* (id) {
            const { home, provider } = yield* findAdded(id)
            // The agent may refuse to sign out twice.
            if ((yield* status(id))._tag === 'SignedIn')
              yield* Effect.mapError(drivers[provider].signOut(home), rejected)
            yield* Effect.tryPromise({
              // An agent that is still closing may write in it meanwhile.
              try: () => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
              catch: () => new Rejected({ message: 'Could not delete the folder of this account. Try again.' }),
            })
            yield* store.deleteAccount(id)
            yield* SubscriptionRef.update(accounts, (list) => list.filter((account) => account.id !== id))
          }, changing.withPermit),
        })
      }),
    )
}
