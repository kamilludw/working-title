import { useAtomRefresh, useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { Fragment, useEffect, useRef, useState } from 'react'
import { accountLabel, type ItemId, type ThreadId } from '../shared/domain.ts'
import type { Hits } from '../shared/rpc/attention.ts'
import type { Distants } from '../shared/rpc/bringIn.ts'
import { isLong, placesOf, wordsIn } from '../shared/search.ts'
import { asideOf, detailOf, useBringIn } from './BringIn.tsx'
import { elsewhereAtom, searchAtom, workspaceAtom } from './backend.ts'
import { Palette } from './Palette.tsx'
import { ProviderIcon } from './ProviderIcon.tsx'

const NOTHING = { accounts: [], projects: [], threads: [] }
const NOWHERE: Distants = { hits: [], cut: false, reading: false, failed: [] }

const NARROW = 'Only the newest are listed. Add a word to narrow it.'

const isLongEnough = (query: string) => wordsIn(query).some(isLong)

/** The time for today, the date for anything older. */
const when = (at: number, now = new Date()) => {
  const date = new Date(at)
  if (date.toDateString() === now.toDateString())
    return date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
  const year = date.getFullYear() === now.getFullYear() ? undefined : 'numeric'
  return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year })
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

/**
 * Finds chats by their messages, answers, commands and changed files, their title and project. Below them, what was said
 * in a terminal or an agent's own app.
 */
export const ChatSearch = (props: {
  readonly onOpen: (thread: ThreadId, item: ItemId | null, query: string) => void
  /** A conversation from elsewhere is about to become a chat. */
  readonly onBringIn: () => void
  readonly onClose: () => void
}) => {
  const workspace = useAtomValue(workspaceAtom)
  const [typed, setTyped] = useState('')
  /** What is searched for: it follows once the user pauses. */
  const [query, setQuery] = useState('')
  const result = useAtomValue(searchAtom(query))
  const askAgain = useAtomRefresh(searchAtom(query))
  // Without words, so that the agents get ready as it opens.
  const others = useAtomValue(elsewhereAtom(isLongEnough(query) ? query : ''))
  const bringIn = useBringIn()
  const answer = AsyncResult.isSuccess(result) ? result.value : null
  useEffect(() => {
    if (!answer?.filling) return
    const timer = setTimeout(askAgain, 3_000)
    return () => clearTimeout(timer)
  }, [answer, askAgain])
  const typing = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(typing.current), [])
  const { accounts, projects, threads } = AsyncResult.isSuccess(workspace) ? workspace.value : NOTHING
  /** Of the search before, until the next has found something, or the list would flash with every letter. */
  const last = useRef<Hits | null>(null)
  if (answer && isLongEnough(query)) last.current = answer
  const list = isLongEnough(query) && !AsyncResult.isFailure(result) ? last.current : null
  const elsewhere = isLongEnough(query) && AsyncResult.isSuccess(others) ? others.value : NOWHERE
  const failed = accounts.filter(({ id, provider }) =>
    AsyncResult.isFailure(others) ? provider !== 'local' : elsewhere.failed.includes(id),
  )
  const note = !isLongEnough(query)
    ? 'Type at least three letters.'
    : AsyncResult.isFailure(result)
      ? 'The search failed.'
      : list === null
        ? 'Searching…'
        : list.cut
          ? NARROW
          : list.filling
            ? 'Older chats are still being added.'
            : AsyncResult.isInitial(others) || elsewhere.reading
              ? 'Conversations from elsewhere are still being read.'
              : elsewhere.cut
                ? NARROW
                : list.hits.length + elsewhere.hits.length === 0 && failed.length > 0
                  ? `Nothing found. ${failed.map((account) => accountLabel(account, accounts)).join(' and ')} could not be asked.`
                  : null
  const found = AsyncResult.isSuccess(result) || AsyncResult.isFailure(result)
  return (
    <Palette
      label="Search all chats"
      placeholder="Search all chats"
      choicesFor={() => [
        ...(list?.hits ?? []).flatMap(({ at, itemId, more, snippet, threadId }) => {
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
        }),
        ...elsewhere.hits.flatMap(({ accountId, conversation, projectId, snippet, words }) => {
          const account = accounts.find(({ id }) => id === accountId)
          const project = projects.find(({ id }) => id === projectId)
          if (!account || !project) return []
          const one = { ...conversation, account }
          return {
            id: `${accountId}/${one.id}`,
            title: one.title,
            detail: [project.name, detailOf(one, project, accounts)].filter(Boolean).join(' · '),
            icon: <ProviderIcon provider={account.provider} />,
            below: snippet && <Marked query={query} text={snippet} />,
            aside: asideOf(one, when(one.at)),
            group: 'Not brought in yet',
            run: () => {
              props.onBringIn()
              void bringIn(projectId, one, { query, words })
            },
          }
        }),
      ]}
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
