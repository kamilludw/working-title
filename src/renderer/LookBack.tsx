import { RegistryContext, useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { type ReactNode, useContext } from 'react'
import type { FoundPlace, lookIn } from '../shared/earlierChats.ts'
import { workspaceAtom } from './backend.ts'
import { IconButton } from './Icon.tsx'
import { openedAtom, revealChatAtom, targetAtom } from './ui.ts'

const useTitle = (id: FoundPlace['threadId'] | undefined) => {
  const workspace = useAtomValue(workspaceAtom)
  return AsyncResult.isSuccess(workspace)
    ? workspace.value.threads.find((thread) => thread.id === id)?.title
    : undefined
}

type Look = NonNullable<ReturnType<typeof lookIn>>
/** What an agent looked up in earlier chats. */
export const LookBackLine = ({ look }: { readonly look: Look }) => {
  const title = useTitle(look._tag === 'Place' ? look.place.threadId : undefined)
  const text =
    look._tag === 'Words'
      ? `Looked for “${look.words}” in earlier chats`
      : title === undefined
        ? 'Looked in earlier chats'
        : `Read “${title}”`
  return <span className="flex-1 truncate">{text}</span>
}

/** Something about a chat, with a button that opens that there, while there is one. */
export const WithPlace = (props: { readonly place: FoundPlace; readonly children: ReactNode }) => {
  const { itemId, threadId } = props.place
  const title = useTitle(threadId)
  const registry = useContext(RegistryContext)
  const open = () => {
    if (itemId !== null) registry.set(targetAtom, { threadId, itemId })
    registry.set(openedAtom, threadId)
    registry.set(revealChatAtom, undefined)
  }
  return (
    <div className="flex items-start gap-2">
      <div className="min-w-0 flex-1">{props.children}</div>
      {title !== undefined && <IconButton icon="external" label={`Open “${title}”`} onClick={open} />}
    </div>
  )
}
