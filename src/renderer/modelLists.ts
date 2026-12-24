import { Cause } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { type Account, type AccountId, accountLabel, type Catalog } from '../shared/domain.ts'

type Catalogs = ReadonlyMap<AccountId, AsyncResult.AsyncResult<Catalog, unknown>>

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
    if (!result) return { models: [], note: null }
    if (AsyncResult.isSuccess(result)) return { models: result.value.models, note: null }
    const [error] = AsyncResult.isFailure(result) ? Cause.prettyErrors(result.cause) : []
    return { models: [], note: AsyncResult.isInitial(result) ? 'Loading…' : (error?.message ?? 'Not available') }
  }
  return usable(accounts, catalogs, current)
    .toSorted((a, b) => a.provider.localeCompare(b.provider))
    .map((account) => ({ account, name: accountLabel(account, accounts), ...listOf(account.id) }))
}
