import { Grant, type Permission, type Provider } from '../shared/domain.ts'
import { mayUseChrome } from './claude/chrome.ts'
import { canWriteOnlyMemory } from './codex/config.ts'

/** Those that change what an agent may do, always in the same order. A local model is run by Codex. */
export const grantsThatCount = (
  grants: ReadonlyArray<Grant>,
  { isStrange, permission, provider }: Agent,
): ReadonlyArray<Grant> => {
  const counts: Record<Grant, boolean> = {
    memory: provider === 'claude' ? grants.includes('memory') : canWriteOnlyMemory(permission, grants),
    chrome: provider === 'claude' && mayUseChrome(grants, isStrange),
  }
  return Grant.literals.filter((grant) => counts[grant])
}
interface Agent {
  readonly provider: Provider
  readonly permission: Permission
  /** Whether it works on a stranger's code. */
  readonly isStrange: boolean
}
