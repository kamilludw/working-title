import { useAtom, useAtomSet, useAtomValue } from '@effect/atom-react'
import { useEffect, useLayoutEffect, useRef } from 'react'
import type { Place } from '../shared/domain.ts'
import { scopeAtom } from './changes.ts'
import { declareCommands, useAppCommands } from './commands.ts'
import { MatchList, SearchBox, SearchResults, walkResults } from './files/FileSearch.tsx'
import { FileTree } from './files/FileTree.tsx'
import { FileView } from './files/FileView.tsx'
import { Replace, ReplaceOutcome } from './files/Replace.tsx'
import { replacingAtom } from './files/replacing.ts'
import { browsingAtom, folderAtom, previewAtom, queryAtom, tabsAtom, unsavedAtom } from './files/state.ts'
import { nameOf, parentOf, show } from './files/tabs.ts'
import { type Buffers, useBuffers } from './files/useBuffers.ts'
import { blamingAtom, historyOfAtom, shownCommitAtom } from './history.ts'
import { IconButton } from './Icon.tsx'
import { OpenDocuments } from './language/OpenDocuments.tsx'
import { foundAtom } from './language/state.ts'
import { panelAtom } from './ui.ts'

// Not ⌘W, which is the window's.
const COMMANDS = declareCommands('Files', { 'close-file': { title: 'Close file', keys: '⌘⌥W' } })

const Tab = (props: {
  readonly file: string
  readonly path: string
  /** Set when another open file has the same name. */
  readonly folder: string | null
  readonly shown: boolean
  readonly onShow: () => void
  readonly onClose: () => void
}) => {
  const { path, shown } = props
  const unsaved = useAtomValue(unsavedAtom(props.file))
  const element = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (shown) element.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [shown])
  return (
    <div
      ref={element}
      className={`flex shrink-0 items-center rounded ${shown ? 'bg-line' : 'text-muted hover:text-text'}`}
      onAuxClick={({ button }) => button === 1 && props.onClose()}
    >
      <button
        type="button"
        role="tab"
        aria-selected={shown}
        aria-label={unsaved ? `${nameOf(path)}, not saved` : undefined}
        title={path}
        className="flex items-center gap-1.5 py-1 pl-2 text-xs"
        onClick={props.onShow}
      >
        {nameOf(path)}
        {props.folder && <span className="text-muted">{props.folder}</span>}
        {unsaved && <span className="size-1.5 rounded-full bg-accent" />}
      </button>
      <IconButton icon="close" label={`Close ${nameOf(path)}`} onClick={props.onClose} />
    </div>
  )
}

/** Only where there is no room for the tree and a file at once. */
const TreeToggle = () => {
  const [browsing, setBrowsing] = useAtom(browsingAtom)
  return (
    <span className="flex @min-[600px]:hidden">
      <IconButton icon="tree" label="All files" aria-pressed={browsing} onClick={() => setBrowsing(!browsing)} />
    </span>
  )
}

const PreviewToggle = ({ file }: { readonly file: string }) => {
  const [preview, setPreview] = useAtom(previewAtom(file))
  return (
    <IconButton
      icon="eye"
      label="Preview"
      title="Preview"
      aria-pressed={preview}
      onClick={() => setPreview(!preview)}
    />
  )
}

const HistoryButtons = ({ path, place }: { readonly place: Place; readonly path: string }) => {
  const [blaming, setBlaming] = useAtom(blamingAtom)
  const setHistoryOf = useAtomSet(historyOfAtom(place))
  const setShown = useAtomSet(shownCommitAtom(place))
  const setScope = useAtomSet(scopeAtom)
  const setPanel = useAtomSet(panelAtom)
  const showHistory = () => {
    setHistoryOf(path)
    setShown(null)
    setScope('history')
    setPanel('changes')
  }
  useAppCommands([
    { id: 'blame', title: blaming ? 'Hide blame' : 'Show blame', run: () => setBlaming(!blaming) },
    { id: 'file-history', title: 'History of this file', run: showHistory },
  ])
  return (
    <span className="flex">
      <IconButton
        icon="blame"
        label="Blame"
        title="Blame"
        aria-pressed={blaming}
        onClick={() => setBlaming(!blaming)}
      />
      <IconButton icon="history" label="History of this file" title="History" onClick={showHistory} />
    </span>
  )
}

const OpenFiles = ({ buffers, place }: { readonly place: Place; readonly buffers: Buffers }) => {
  const folder = useAtomValue(folderAtom(place))
  const [{ open, shown, recent }, setTabs] = useAtom(tabsAtom(folder))
  useAppCommands([
    {
      ...COMMANDS['close-file'],
      run: () => shown !== null && void buffers.close(shown),
    },
  ])
  if (shown === null) return null
  const names = Map.groupBy(open, nameOf)
  return (
    <>
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-line px-2">
        <TreeToggle />
        <div
          role="tablist"
          aria-label="Open files"
          className="flex min-w-0 flex-1 gap-1 overflow-x-auto [scrollbar-width:none]"
        >
          {open.map((path) => (
            <Tab
              key={path}
              path={path}
              file={`${folder}/${path}`}
              folder={(names.get(nameOf(path))?.length ?? 0) > 1 ? nameOf(parentOf(path)) || '.' : null}
              shown={path === shown}
              onShow={() => setTabs(show({ open, shown, recent }, path))}
              onClose={() => void buffers.close(path)}
            />
          ))}
        </div>
        <HistoryButtons place={place} path={shown} />
        {/\.(md|markdown|svg)$/i.test(shown) && <PreviewToggle file={`${folder}/${shown}`} />}
      </div>
      <OpenDocuments place={place} open={open} shown={shown} />
      <FileView key={`${folder}/${shown}`} place={place} path={shown} buffers={buffers} />
    </>
  )
}

export const FilesPanel = ({ place }: { readonly place: Place }) => {
  const folder = useAtomValue(folderAtom(place))
  const { shown } = useAtomValue(tabsAtom(folder))
  const browsing = useAtomValue(browsingAtom)
  const query = useAtomValue(queryAtom)
  const replacing = useAtomValue(replacingAtom)
  const buffers = useBuffers(place)
  const [found, setFound] = useAtom(foundAtom(folder))
  // Whoever types a search wants to see that.
  useEffect(() => setFound(null), [query, setFound])
  return (
    <div className="@container min-h-0 flex-1">
      <div className="flex h-full">
        {/* biome-ignore lint/a11y/noStaticElementInteractions: only moves the focus between what is in it. */}
        <div
          className={`flex min-w-0 flex-col ${
            shown === null
              ? 'flex-1'
              : `border-line @max-[600px]:flex-1 @min-[600px]:w-[clamp(13rem,32%,20rem)] @min-[600px]:shrink-0 @min-[600px]:border-r ${browsing ? '' : '@max-[600px]:hidden'}`
          }`}
          onKeyDown={walkResults}
        >
          <div className="flex h-9 shrink-0 items-center gap-1 px-2">
            {shown !== null && <TreeToggle />}
            <SearchBox />
          </div>
          <ReplaceOutcome place={place} buffers={buffers} />
          {found ? (
            <section aria-label="Found" className="min-h-0 flex-1 overflow-y-auto pb-2 text-xs">
              <div className="flex items-center pr-2 pl-3">
                <p role="status" className="min-w-0 flex-1 truncate text-muted" title={found.title}>
                  {found.title}
                </p>
                <IconButton icon="close" label="Close the list" onClick={() => setFound(null)} />
              </div>
              <MatchList place={place} matches={found.matches} />
            </section>
          ) : query === '' ? (
            <FileTree key={folder} place={place} shown={shown} buffers={buffers} />
          ) : replacing ? (
            <Replace place={place} buffers={buffers} />
          ) : (
            <SearchResults place={place} />
          )}
        </div>
        {shown !== null && (
          <div className={`flex min-w-0 flex-1 flex-col ${browsing ? '@max-[600px]:hidden' : ''}`}>
            <OpenFiles place={place} buffers={buffers} />
          </div>
        )}
      </div>
    </div>
  )
}
