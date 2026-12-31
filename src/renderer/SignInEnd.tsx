import { RegistryContext, useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { useContext, useEffect } from 'react'
import type { AccountId } from '../shared/domain.ts'
import { signInEndText } from '../shared/obstacleText.ts'
import { statusAtom } from './backend.ts'

/** Says so when Claude's sign-in may end before something planned at `at`. Takes no room until the agent has told. */
export const SignInEnd = ({ account, at }: { readonly account: AccountId; readonly at: number }) => {
  const registry = useContext(RegistryContext)
  const atom = statusAtom(account)
  const status = useAtomValue(atom)
  const text = signInEndText(AsyncResult.isSuccess(status) ? status.value : null, at)
  // What is known may be days old, and the user may have signed in again elsewhere.
  useEffect(() => {
    const refresh = () => {
      const { waiting } = registry.get(atom)
      if (!waiting) registry.refresh(atom)
    }
    refresh()
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [registry, atom])
  return text === null ? null : <p className="text-xs text-muted">{text}</p>
}
