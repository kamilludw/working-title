import { RegistryContext, useAtomValue } from '@effect/atom-react'
import { Effect } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import { useContext } from 'react'
import type { Thread, ThreadId } from '../shared/domain.ts'
import { expectingAtom, workspaceAtom } from './backend.ts'
import { errorAtom, useCall } from './call.ts'
import { type Finishing, finishing, sharing } from './chats.ts'
import { useAppCommands } from './commands.ts'
import { inspectWorktree, removeWorktrees } from './removeWorktrees.ts'
import { useSeeSetAside } from './SetAside.tsx'
import { openedAtom } from './ui.ts'
import { nameOf } from './worktrees.ts'

/** The chat that is being finished. One at a time: each has a question. */
const underwayAtom = Atom.make<ThreadId | null>(null).pipe(Atom.keepAlive)

/** What the button does. */
export const aboutFinishing = (how: Finishing) => {
  if (how._tag === 'Remove') return 'Archive this chat and remove its worktree'
  return how.shared ? 'Archive this chat. The folder stays: another chat uses it' : 'Archive this chat'
}

/** Puts a chat away with its worktree. It resolves to true once that is done, and to false when all stays as it is. */
export const useFinishChat = () => {
  const registry = useContext(RegistryContext)
  const call = useCall()
  const seeSetAside = useSeeSetAside()
  const underway = useAtomValue(underwayAtom)
  const finish = async (id: ThreadId) => {
    if (registry.get(underwayAtom) !== null || !(await seeSetAside(id, 'Finish'))) return false
    const workspace = registry.get(workspaceAtom)
    if (!AsyncResult.isSuccess(workspace)) return false
    const thread = workspace.value.threads.find((it) => it.id === id)
    const how = thread && finishing(thread, workspace.value, registry.get(expectingAtom))
    if (!thread || !how || registry.get(underwayAtom) !== null) return false
    const { projectId, title } = thread
    let isFinished = false
    let note: string | null = null
    registry.set(underwayAtom, id)
    await call((client) =>
      Effect.gen(function* () {
        const listed =
          how._tag === 'Remove' && (yield* client('ListWorktrees', { projectId })).find(({ path }) => path === how.path)
        if (listed) {
          const state =
            listed.fixed === null
              ? yield* inspectWorktree(client, projectId, listed.path).pipe(Effect.orElseSucceed(() => null))
              : null
          if (state) {
            // Those in the archive.
            const chats = sharing(workspace.value, id).map((chat) => chat.id)
            const problems = yield* removeWorktrees(client, registry, projectId, [{ worktree: listed, state, chats }], {
              finishing: title,
            })
            if (problems === null) return
            if (problems.length > 0) return yield* Effect.fail({ message: problems.join('\n') })
          } else note = `The folder stays: ${nameOf(listed.path)} can’t be removed.`
        }
        yield* client('ArchiveThread', { threadId: id, on: true })
        isFinished = true
      }),
    )
    registry.set(underwayAtom, null)
    if (note !== null && isFinished) registry.set(errorAtom, note)
    return isFinished
  }
  return { finish, isBusy: underway !== null }
}

/** For the chat whose pull request is shown, once that is merged. */
export const FinishChat = ({ thread, className }: { readonly thread: Thread; readonly className: string }) => {
  const registry = useContext(RegistryContext)
  const workspace = useAtomValue(workspaceAtom)
  const expecting = useAtomValue(expectingAtom)
  const { finish, isBusy } = useFinishChat()
  const how = AsyncResult.isSuccess(workspace) ? finishing(thread, workspace.value, expecting) : null
  const run = async () => {
    // To the overview, which has what is next.
    if ((await finish(thread.id)) && registry.get(openedAtom) === thread.id) registry.set(openedAtom, null)
  }
  useAppCommands(how && !isBusy ? [{ id: 'finish', run: () => void run() }] : [])
  if (!how) return null
  return (
    <button
      type="button"
      className={`${className} aria-disabled:opacity-50`}
      title={aboutFinishing(how)}
      aria-disabled={isBusy}
      onClick={run}
    >
      Finish
    </button>
  )
}
