import { RegistryContext, useAtomValue } from '@effect/atom-react'
import { Cause, Exit } from 'effect'
import { Atom, type AtomRegistry } from 'effect/reactivity'
import { useCallback, useContext } from 'react'
import { askNow } from './again.ts'
import { type Call, send } from './backend.ts'

/** What went wrong last, shown above everything until dismissed. */
export const errorAtom = Atom.make<string | null>(null).pipe(Atom.keepAlive)

export const messageOf = (cause: Cause.Cause<unknown>) =>
  Cause.prettyErrors(cause)[0]?.message ?? 'Something went wrong.'

/** What was asked of the backend when it last failed, and what the window said about it. */
let failed: { readonly actions: ReadonlySet<string>; readonly message: string } | null = null

/**
 * Call it when something starts, and what it returns when that ends. Shows why it failed. That it worked only takes away
 * what the same action had to say before the start: of two files saved at once, one may fail.
 */
export const reporting = (registry: AtomRegistry.AtomRegistry) => {
  const before = failed
  return (actions: ReadonlySet<string>, exit: Exit.Exit<unknown, unknown>) => {
    if (Exit.isFailure(exit)) {
      failed = { actions, message: messageOf(exit.cause) }
      registry.set(errorAtom, failed.message)
    } else if (
      failed &&
      failed === before &&
      registry.get(errorAtom) === failed.message &&
      !failed.actions.isDisjointFrom(actions)
    )
      registry.set(errorAtom, null)
  }
}

/** Sends a request. It resolves to true when that succeeded; otherwise the window shows why it didn't. */
export const useCall = () => {
  const registry = useContext(RegistryContext)
  return useCallback(
    async (request: Call) => {
      const report = reporting(registry)
      const actions = new Set<string>()
      const exit = await send(registry, (client) =>
        request(
          new Proxy(client, {
            apply: (ask, self, args) => {
              actions.add(args[0])
              return Reflect.apply(ask, self, args)
            },
          }),
        ),
      )
      report(actions, exit)
      askNow()
      return Exit.isSuccess(exit)
    },
    [registry],
  )
}
export const useError = () => useAtomValue(errorAtom)
