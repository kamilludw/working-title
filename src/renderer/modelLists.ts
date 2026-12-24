import { Cause } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { type Account, type AccountId, accountLabel, type Catalog } from '../shared/domain.ts'

/** What `ModelMenu` offers. */
export const modelLists = (
  accounts: ReadonlyArray<Account>,
  catalogs: ReadonlyMap<AccountId, AsyncResult.AsyncResult<Catalog, unknown>>,
) => {
  const listOf = (id: AccountId) => {
    const result = catalogs.get(id)
    if (!result) return { models: [], note: null }
    if (AsyncResult.isSuccess(result)) return { models: result.value.models, note: null }
    const [error] = AsyncResult.isFailure(result) ? Cause.prettyErrors(result.cause) : []
    return { models: [], note: AsyncResult.isInitial(result) ? 'Loading…' : (error?.message ?? 'Not available') }
  }
  return accounts
    .toSorted((a, b) => a.provider.localeCompare(b.provider))
    .map((account) => ({ account, name: accountLabel(account, accounts), ...listOf(account.id) }))
}
