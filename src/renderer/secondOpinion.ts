import { RegistryContext, useAtomValue } from '@effect/atom-react'
import { Effect } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { useContext } from 'react'
import { askedFor, askToReviewChanges } from '../shared/asks.ts'
import {
  NEW_REVIEW,
  NEW_THREAD,
  type Place,
  PROVIDER_NAMES,
  type Provider,
  UNSET,
  type Workspace,
  withoutExtras,
} from '../shared/domain.ts'
import type { DiffSize } from '../shared/rpc/git.ts'
import { transcriptAtom, workspaceAtom } from './backend.ts'
import { useCall } from './call.ts'
import { reviewedAtom } from './tour.ts'
import { draftsAtom, openedAtom, revealAtom } from './ui.ts'

/** The other of the two agents, as it was used last. Null without one. A local model is no match for either. */
export const otherAgent = ({ accounts, threads }: Workspace, provider: Provider | undefined) => {
  const others = accounts.filter((account) => account.provider !== 'local' && account.provider !== provider)
  const latest = threads.find(({ account }) => others.some(({ id }) => id === account))
  const account = others.find(({ id }) => id === latest?.account) ?? others[0]
  return account ? { account, settings: withoutExtras(latest?.settings ?? UNSET) } : null
}

/**
 * Has the other agent look at the changes in a chat's folder: a new chat there, with the request in its message box.
 * Null without another agent. `base` is what a whole branch is compared with, `size` how much is shown.
 */
export const useSecondOpinion = ({ threadId }: Place, base: string | null, size: DiffSize) => {
  const workspace = useAtomValue(workspaceAtom)
  const registry = useContext(RegistryContext)
  const call = useCall()
  if (!AsyncResult.isSuccess(workspace)) return null
  const thread = workspace.value.threads.find(({ id }) => id === threadId)
  const other = otherAgent(workspace.value, thread?.provider)
  if (!thread || !other) return null
  const { account, settings } = other
  const { projectId, worktree } = thread
  // Its request always begins the same, so an agent could only give every review one name.
  const name = [NEW_THREAD, NEW_REVIEW].includes(thread.title) ? null : thread.title
  const title = name && `Review: ${name.replace(/^Review: /, '')}`
  const ask = () =>
    call((client) =>
      Effect.gen(function* () {
        const transcript = registry.get(transcriptAtom(thread.id))
        const asked = AsyncResult.isSuccess(transcript) ? askedFor(transcript.value.items) : ''
        const text = askToReviewChanges(base, size, name, asked)
        const { id } = yield* client('CreateThread', { projectId, path: worktree?.path ?? null, aside: true })
        if (title !== null) yield* client('RenameThread', { threadId: id, title })
        yield* client('ConfigureThread', { threadId: id, accountId: account.id, settings })
        registry.set(reviewedAtom(id), thread.id)
        registry.set(draftsAtom, { id, message: { text, images: [] } })
        registry.set(openedAtom, id)
        registry.set(revealAtom, undefined)
      }),
    )
  return { ask, name: PROVIDER_NAMES[account.provider] }
}
