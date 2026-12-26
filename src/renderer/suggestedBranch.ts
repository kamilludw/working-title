import { useAtomValue } from '@effect/atom-react'
import { AsyncResult, Atom } from 'effect/reactivity'
import { useEffect, useRef, useState } from 'react'
import { NEW_THREAD, type Place, type ThreadId } from '../shared/domain.ts'
import { BRANCH_PATTERN, suggestBranch } from '../shared/ticket.ts'
import { workspaceAtom } from './backend.ts'
import type { useBranches } from './branches.ts'
import { branchPatternAtom } from './startAtoms.ts'
import { draftAtom } from './ui.ts'

/** What tells what a chat is about, the best first. */
const textsAtom = Atom.family((id: ThreadId | null) =>
  Atom.make((get): ReadonlyArray<string> => {
    const workspace = get(workspaceAtom)
    const thread = AsyncResult.isSuccess(workspace) ? workspace.value.threads.find((it) => it.id === id) : undefined
    if (!thread) return []
    const title = thread.title === NEW_THREAD ? [] : [thread.title]
    const draft = get(draftAtom(thread.id)).split('\n')
    // What is written later on says less about the whole.
    return thread.providerThreadOf === null ? [...draft, ...title] : [...title, ...draft]
  }),
)

/** A name for a new branch of a chat. Empty until all is there that it takes, and when there is nothing to go by. */
export const useSuggestedBranch = ({ projectId, threadId }: Place, branches: ReturnType<typeof useBranches>) => {
  const texts = useAtomValue(textsAtom(threadId))
  const pattern = useAtomValue(branchPatternAtom(projectId))
  if (!AsyncResult.isSuccess(branches) || branches.waiting || !AsyncResult.isSuccess(pattern)) return ''
  const taken = branches.value.map(({ name }) => name.replace(/^origin\//, ''))
  return suggestBranch(pattern.value ?? BRANCH_PATTERN, texts, taken)
}

/** A field for the name of a branch. A suggestion can come late, and only counts while the user has typed nothing. */
export const useBranchName = (initial: string, suggested: string) => {
  const input = useRef<HTMLInputElement>(null)
  const [typed, setName] = useState(initial === '' ? null : initial)
  useEffect(() => {
    // So that typing replaces it.
    if (typed === null && document.activeElement === input.current) input.current?.select()
  }, [suggested])
  return { input, name: typed ?? suggested, setName }
}
