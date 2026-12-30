import { useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import type { MoveAnswer, Thread } from '../shared/domain.ts'
import { workspaceAtom } from './backend.ts'
import { useCall } from './call.ts'
import { nameOf } from './files/tabs.ts'
import { IconButton } from './Icon.tsx'
import { once } from './once.ts'

/** Once a chat's work went on in another repo: where that is, and the way there or back. */
export const MoveLineView = ({ active, thread }: { readonly active: boolean; readonly thread: Thread }) => {
  const { id: threadId, moveLine: line, projectId, worktree } = thread
  const workspace = useAtomValue(workspaceAtom)
  const call = useCall()
  if (!line || !AsyncResult.isSuccess(workspace)) return null
  const { projects } = workspace.value
  const answer = (answer: MoveAnswer) => call((client) => client('AnswerMove', { threadId, answer }))
  const isQuestion = line._tag === 'Asks'
  const go = async () => {
    const isStranger = isQuestion && !projects.some(({ path }) => path === line.repo)
    if (isStranger && !(await window.bridge.trustFolder(line.repo))) return
    await answer(isQuestion ? 'go' : 'back')
  }
  const folder = isQuestion ? line.folder : (worktree?.path ?? projects.find(({ id }) => id === projectId)?.path ?? '')
  const name = projects.find(({ path }) => path === folder)?.name ?? nameOf(folder)
  return (
    <section
      aria-label="Where the work is"
      className="mx-auto flex w-full max-w-3xl items-center gap-1 pr-[25px] pb-2 pl-5 text-xs text-muted"
    >
      <span className="min-w-0 flex-1 truncate" title={folder}>
        {isQuestion ? `Works in ${name} now.` : `Moved to ${name}, where the work is.`}
      </span>
      {line.waits && active ? (
        <span className="shrink-0">{isQuestion ? 'Moves' : 'Goes back'} when this turn ends</span>
      ) : (
        <button type="button" className="shrink-0 rounded px-1 text-text hover:bg-line" onClick={once(() => void go())}>
          {isQuestion ? 'Move chat there' : 'Back'}
        </button>
      )}
      <IconButton icon="close" label={isQuestion ? 'Stay here' : 'Hide this'} onClick={() => void answer('dismiss')} />
    </section>
  )
}
