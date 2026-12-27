import type { Account, Permission, ProjectId, Settings } from '../shared/domain.ts'

/** What was chosen for the lines of Start from a ticket. */
export interface Choices {
  /** Null for the one that is open. */
  readonly projectId: ProjectId | null
  readonly agent: { readonly account: Account; readonly settings: Settings } | null
  /** Null until it is chosen here: full access never comes from another chat. */
  readonly allowed: Permission | null
  readonly planning: boolean
  /** The lines that get a branch of their own all the same. */
  readonly apart: ReadonlySet<string>
}
export const NO_CHOICES: Choices = { projectId: null, agent: null, allowed: null, planning: false, apart: new Set() }

/** Once the lines of an earlier opening are gone: only what was chosen since. `kept` is what there was at the opening. */
export const chosenSince = (kept: Choices, now: Choices): Choices => ({
  projectId: now.projectId === kept.projectId ? null : now.projectId,
  agent: now.agent === kept.agent ? null : now.agent,
  allowed: now.allowed === kept.allowed ? null : now.allowed,
  planning: now.planning && !kept.planning,
  apart: NO_CHOICES.apart,
})
