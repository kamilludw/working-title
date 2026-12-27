import { Cause, Option } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { type Account, type AccountId, accountLabel, type Catalog } from '../shared/domain.ts'

type Catalogs = ReadonlyMap<AccountId, AsyncResult.AsyncResult<Catalog, unknown>>

/** A list that can't be read anew stays. It keeps its age, so that it is asked for again. */
export const lastKnown = <A, E>(result: AsyncResult.AsyncResult<A, E>): AsyncResult.AsyncResult<A, E> =>
  AsyncResult.isFailure(result) && Option.isSome(result.previousSuccess)
    ? AsyncResult.success(result.previousSuccess.value.value, {
        timestamp: result.previousSuccess.value.timestamp,
        waiting: result.waiting,
      })
    : result

/** Without the local models where there are none, as most people never have any. `current` is always there. */
export const usable = (accounts: ReadonlyArray<Account>, catalogs: Catalogs, current: AccountId | undefined) =>
  accounts.filter(({ id, provider }) => {
    const result = catalogs.get(id)
    const hasModels = result !== undefined && AsyncResult.isSuccess(result) && result.value.models.length > 0
    return provider !== 'local' || id === current || hasModels
  })

/** What `ModelMenu` offers. */
export const modelLists = (accounts: ReadonlyArray<Account>, catalogs: Catalogs, current: AccountId | undefined) => {
  const listOf = (id: AccountId) => {
    const result = catalogs.get(id)
    if (!result) return { models: [], note: null, isLoading: false }
    if (AsyncResult.isSuccess(result)) return { models: result.value.models, note: null, isLoading: false }
    const [error] = AsyncResult.isFailure(result) ? Cause.prettyErrors(result.cause) : []
    const isLoading = AsyncResult.isInitial(result)
    return { models: [], note: isLoading ? 'Loading…' : (error?.message ?? 'Not available'), isLoading }
  }
  return usable(accounts, catalogs, current)
    .toSorted((a, b) => a.provider.localeCompare(b.provider))
    .map((account) => ({ account, name: accountLabel(account, accounts), ...listOf(account.id) }))
}
