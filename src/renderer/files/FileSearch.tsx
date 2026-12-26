import { useAtom, useAtomValue } from '@effect/atom-react'
import { Result } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { type KeyboardEvent, useEffect, useRef } from 'react'
import type { Place } from '../../shared/domain.ts'
import { type SearchMatch, WHOLE } from '../../shared/rpc/files.ts'
import { messageOf } from '../call.ts'
import { withKeys } from '../commands.ts'
import { Icon, IconButton, SEARCH_SWITCHES } from '../Icon.tsx'
import { openFile } from '../openFile.ts'
import { replacingAtom } from './replacing.ts'
import { folderAtom, optionsAtom, queryAtom, searchAtom, searchFolderAtom, searchWantedAtom } from './state.ts'
import { nameOf, parentOf } from './tabs.ts'

/** `onQuery`: whoever types a search wants to see that, and not what else is listed. */
export const SearchBox = ({ onQuery, place }: { readonly place: Place; readonly onQuery: () => void }) => {
  const input = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useAtom(queryAtom)
  const change = (query: string) => {
    setQuery(query)
    onQuery()
  }
  const [folder, setFolder] = useAtom(searchFolderAtom(useAtomValue(folderAtom(place))))
  const [options, setOptions] = useAtom(optionsAtom)
  const [wanted, setWanted] = useAtom(searchWantedAtom)
  const [replacing, setReplacing] = useAtom(replacingAtom)
  useEffect(() => {
    if (!wanted) return
    setWanted(false)
    input.current?.focus()
    input.current?.select()
  }, [wanted, setWanted])
  return (
    <search className="flex min-w-0 flex-1 flex-wrap items-center rounded border border-line bg-panel pl-2 focus-within:border-accent">
      <Icon name="search" className="shrink-0 text-muted" />
      <input
        ref={input}
        aria-label="Search in files"
        placeholder="Search"
        title={withKeys('Search in files', 'search-files')}
        className="min-w-0 flex-1 bg-transparent px-1.5 py-1 text-[13px]"
        // The box around it shows the focus.
        style={{ outline: 'none' }}
        value={query}
        onChange={({ target }) => change(target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
          event.preventDefault()
          setFolder(WHOLE)
          change('')
        }}
      />
      {query !== '' &&
        SEARCH_SWITCHES.map(([option, icon, label]) => (
          <IconButton
            key={option}
            icon={icon}
            label={label}
            title={label}
            aria-pressed={options[option]}
            onClick={() => setOptions({ ...options, [option]: !options[option] })}
          />
        ))}
      {query !== '' && !folder.ignored && (
        <IconButton
          icon="replace"
          label="Replace"
          title={withKeys('Replace', 'replace-in-files')}
          aria-pressed={replacing}
          onClick={() => setReplacing(!replacing)}
        />
      )}
      {folder.path !== '' && (
        // On a line of its own, or a narrow box has no room for what is typed.
        <span className="flex min-w-0 basis-full items-center text-xs" title={folder.path}>
          <span className="truncate text-muted">{`in ${nameOf(folder.path)}`}</span>
          <IconButton icon="close" label="Search everywhere" onClick={() => setFolder(WHOLE)} />
        </span>
      )}
    </search>
  )
}

/** The text of a match, with what matched marked. */
const Marked = ({ ranges, text }: SearchMatch) => {
  const ends = [0, ...ranges.map(([, to]) => to)]
  return (
    <>
      {ranges.map(([from, to], index) => (
        <span key={from}>
          {text.slice(ends[index], from)}
          <mark className="rounded-xs bg-warn/30 text-inherit">{text.slice(from, to)}</mark>
        </span>
      ))}
      {text.slice(ends.at(-1))}
    </>
  )
}

/** Up and down go from the search box to the first result and on. For whatever is around both. */
export const walkResults = (event: KeyboardEvent<HTMLElement>) => {
  const step = { ArrowDown: 1, ArrowUp: -1 }[event.key]
  const all = [...event.currentTarget.querySelectorAll<HTMLElement>('search > input, [data-result]')]
  const at = all.indexOf(event.target as HTMLElement)
  if (!step || at === -1 || all.length === 1) return
  event.preventDefault()
  all[at + step]?.focus()
}

/** Such as `12 lines in 3 files`. Replace counts each match in them. */
export const countOf = (matches: ReadonlyArray<SearchMatch>, capped = false) => {
  const files = new Set(matches.map(({ path }) => path)).size
  const lines = `${matches.length.toLocaleString('en')}${capped ? '+' : ''} ${matches.length === 1 ? 'line' : 'lines'}`
  return `${lines} in ${files} ${files === 1 ? 'file' : 'files'}`
}

/** By their text, so that the one with the focus stays the same when lines are added above it. */
const numbered = (matches: ReadonlyArray<SearchMatch>) => {
  const seen = new Map<string, number>()
  return matches.map((match) => {
    const nth = seen.get(match.text) ?? 0
    seen.set(match.text, nth + 1)
    return { match, key: `${nth} ${match.text}` }
  })
}

/** Lines of files, by file. A click opens one. */
export const MatchList = ({
  matches,
  place,
}: {
  readonly place: Place
  readonly matches: ReadonlyArray<SearchMatch>
}) => (
  <>
    {[...Map.groupBy(matches, ({ path }) => path)].map(([path, matches]) => (
      <section key={path} aria-label={path} className="[contain-intrinsic-height:auto_72px] [content-visibility:auto]">
        <h3 className="flex h-6 items-center gap-1.5 px-3 whitespace-nowrap" title={path}>
          <Icon name="files" className="text-muted" />
          <span className="truncate font-semibold">{nameOf(path)}</span>
          <span className="min-w-8 shrink-[99] truncate text-muted">{parentOf(path)}</span>
        </h3>
        {numbered(matches).map(({ key, match }) => (
          <button
            key={key}
            type="button"
            data-result
            className="flex h-6 w-full items-center gap-2 px-3 text-left font-mono hover:bg-panel focus-visible:bg-line focus-visible:outline-none"
            onClick={() => openFile(place, path, match.line, match)}
          >
            <span className="w-8 shrink-0 text-right text-muted">{match.line}</span>
            <span className="truncate whitespace-pre">
              <Marked {...match} />
            </span>
          </button>
        ))}
      </section>
    ))}
  </>
)

/** What the search box finds, by file. */
export const SearchResults = ({ place }: { readonly place: Place }) => {
  const result = useAtomValue(searchAtom(place))
  const now = AsyncResult.isSuccess(result) ? result.value : null
  const problem =
    now && Result.isFailure(now)
      ? now.failure.message
      : AsyncResult.isFailure(result) && !result.waiting
        ? messageOf(result.cause)
        : null
  if (problem !== null)
    return (
      <p role="alert" className="px-3 py-2 text-xs text-bad">
        {problem}
      </p>
    )
  const found = now && Result.isSuccess(now) ? now.success : null
  const matches = found?.matches ?? []
  return (
    <div className="min-h-0 flex-1 overflow-y-auto pb-2 text-xs">
      <p role="status" className="px-3 py-1 text-muted">
        {found === null ? 'Searching…' : matches.length === 0 ? 'Nothing found.' : countOf(matches, found.capped)}
      </p>
      <MatchList place={place} matches={matches} />
    </div>
  )
}
