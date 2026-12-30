import { AsyncResult } from 'effect/reactivity'
import { type Account, type AccountId, type Catalog, UNSET } from '../shared/domain.ts'
import type { Rival } from '../shared/rpc/start.ts'
import { families } from './families.ts'
import { resolve, withModel } from './settings.ts'

/**
 * The strongest model that isn't compared yet, a newest version before older ones. Null when nothing else is known. A
 * local one is never suggested, as it may take minutes to load.
 */
export const nextRival = (
  compared: ReadonlyArray<Rival>,
  accounts: ReadonlyArray<Account>,
  catalogs: ReadonlyMap<AccountId, AsyncResult.AsyncResult<Catalog, unknown>>,
): Rival | null => {
  const offered = accounts.flatMap(({ id, provider }) => {
    const catalog = catalogs.get(id)
    return provider !== 'local' && catalog && AsyncResult.isSuccess(catalog) ? [{ id, provider, ...catalog.value }] : []
  })
  const taken = new Set(
    compared.flatMap(({ accountId, settings }) =>
      offered.filter(({ id }) => id === accountId).map((one) => resolve(one, settings, one.provider).shown.model),
    ),
  )
  const [next] = offered
    .flatMap((one) =>
      families(one.models).flatMap(({ versions }) => versions.map(({ model }, age) => ({ age, model, one }))),
    )
    .filter(({ model }) => !taken.has(model.id))
    .sort((a, b) => a.age - b.age)
  if (!next) return null
  const { model, one } = next
  const settings = withModel(resolve(one, UNSET, one.provider).shown, model)
  return { accountId: one.id, settings: { ...settings, speed: null, ultracode: null } }
}
