import { useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { useEffect, useRef, useState } from 'react'
import type { ItemId, ThreadId } from '../shared/domain.ts'
import type { Hits } from '../shared/rpc/attention.ts'
import { searchAtom, workspaceAtom } from './backend.ts'
import { Palette } from './Palette.tsx'
import { ProviderIcon } from './ProviderIcon.tsx'

const SHORTEST = 3
const isLongEnough = (query: string) => query.split(/\s+/).some((word) => [...word].length >= SHORTEST)

/** The time for today, the date for anything older. */
const when = (at: number, now = new Date()) => {
  const date = new Date(at)
  if (date.toDateString() === now.toDateString())
    return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
  const year = date.getFullYear() === now.getFullYear() ? undefined : 'numeric'
  return date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year })
}

const Marked = ({ query, text }: { readonly query: string; readonly text: string }) => {
  const words = query.split(/\s+/).filter((word) => word !== '')
  const parts = text.split(
    new RegExp(`(${words.map((word) => word.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')).join('|')})`, 'gi'),
  )
  return parts.map((part, index) =>
    // The words are what the text was split at.
    index % 2 === 1 ? (
      // biome-ignore lint/suspicious/noArrayIndexKey: the parts have no other identity.
      <mark key={index} className="bg-transparent font-semibold text-text">
        {part}
      </mark>
    ) : (
      part
    ),
  )
}

/** Finds chats by their messages, answers, commands and changed files, their title and project. */
export const ChatSearch = (props: {
  readonly onOpen: (thread: ThreadId, item: ItemId | null) => void
  readonly onClose: () => void
}) => {
  const workspace = useAtomValue(workspaceAtom)
  const [typed, setTyped] = useState('')
  /** What is searched for: it follows once the user pauses. */
  const [query, setQuery] = useState('')
  const result = useAtomValue(searchAtom(query))
  const typing = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(typing.current), [])
  const { projects, threads } = AsyncResult.isSuccess(workspace) ? workspace.value : { projects: [], threads: [] }
  /** Of the search before, until the next has found something, or the list would flash with every letter. */
  const last = useRef<Hits | null>(null)
  if (AsyncResult.isSuccess(result) && isLongEnough(query)) last.current = result.value
  const list = isLongEnough(query) && !AsyncResult.isFailure(result) ? last.current : null
  const note = !isLongEnough(query)
    ? 'Type at least three letters.'
    : AsyncResult.isFailure(result)
      ? 'The search failed.'
      : list === null
        ? 'Searching…'
        : list.cut
          ? 'Only the newest are listed. Add a word to narrow it.'
          : null
  const found = AsyncResult.isSuccess(result) || AsyncResult.isFailure(result)
  return (
    <Palette
      label="Search all chats"
      placeholder="Search all chats"
      choicesFor={() =>
        (list?.hits ?? []).flatMap(({ at, itemId, more, snippet, threadId }) => {
          const thread = threads.find(({ id }) => id === threadId)
          if (!thread) return []
          return {
            id: `${threadId}/${itemId}`,
            title: thread.title,
            detail: projects.find(({ id }) => id === thread.projectId)?.name,
            icon: <ProviderIcon provider={thread.provider} />,
            below: snippet && <Marked query={query} text={snippet} />,
            aside: [more > 0 && `+${more}`, at !== null && when(at)].filter(Boolean).join(' · '),
            run: () => props.onOpen(threadId, itemId),
          }
        })
      }
      note={note}
      stale={typed !== query || (isLongEnough(query) && !found)}
      onQuery={(next) => {
        clearTimeout(typing.current)
        setTyped(next.trim())
        typing.current = setTimeout(setQuery, 120, next.trim())
      }}
      onClose={props.onClose}
    />
  )
}
