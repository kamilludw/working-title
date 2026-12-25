import { useAtomRefresh, useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { Fragment, useEffect, useRef, useState } from 'react'
import type { ItemId, ThreadId } from '../shared/domain.ts'
import type { Hits } from '../shared/rpc/attention.ts'
import { isLong, placesOf, wordsIn } from '../shared/search.ts'
import { searchAtom, workspaceAtom } from './backend.ts'
import { Palette } from './Palette.tsx'
import { ProviderIcon } from './ProviderIcon.tsx'

const isLongEnough = (query: string) => wordsIn(query).some(isLong)

/** The time for today, the date for anything older. */
const when = (at: number, now = new Date()) => {
  const date = new Date(at)
  if (date.toDateString() === now.toDateString())
    return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
  const year = date.getFullYear() === now.getFullYear() ? undefined : 'numeric'
  return date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year })
}

const Marked = ({ query, text }: { readonly query: string; readonly text: string }) => {
  const places = placesOf(text, wordsIn(query))
  return (
    <>
      {places.map(({ end, start }, nth) => (
        <Fragment key={start}>
          {text.slice(places[nth - 1]?.end ?? 0, start)}
          <mark className="bg-transparent font-semibold text-text">{text.slice(start, end)}</mark>
        </Fragment>
      ))}
      {text.slice(places.at(-1)?.end ?? 0)}
    </>
  )
}

/** Finds chats by their messages, answers, commands and changed files, their title and project. */
export const ChatSearch = (props: {
  readonly onOpen: (thread: ThreadId, item: ItemId | null, query: string) => void
  readonly onClose: () => void
}) => {
  const workspace = useAtomValue(workspaceAtom)
  const [typed, setTyped] = useState('')
  /** What is searched for: it follows once the user pauses. */
  const [query, setQuery] = useState('')
  const result = useAtomValue(searchAtom(query))
  const askAgain = useAtomRefresh(searchAtom(query))
  const answer = AsyncResult.isSuccess(result) ? result.value : null
  useEffect(() => {
    if (!answer?.filling) return
    const timer = setTimeout(askAgain, 3_000)
    return () => clearTimeout(timer)
  }, [answer, askAgain])
  const typing = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(typing.current), [])
  const { projects, threads } = AsyncResult.isSuccess(workspace) ? workspace.value : { projects: [], threads: [] }
  /** Of the search before, until the next has found something, or the list would flash with every letter. */
  const last = useRef<Hits | null>(null)
  if (answer && isLongEnough(query)) last.current = answer
  const list = isLongEnough(query) && !AsyncResult.isFailure(result) ? last.current : null
  const note = !isLongEnough(query)
    ? 'Type at least three letters.'
    : AsyncResult.isFailure(result)
      ? 'The search failed.'
      : list === null
        ? 'Searching…'
        : list.cut
          ? 'Only the newest are listed. Add a word to narrow it.'
          : list.filling
            ? 'Older chats are still being added.'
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
            run: () => props.onOpen(threadId, itemId, query),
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
