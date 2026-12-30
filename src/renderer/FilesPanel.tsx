import { useAtom, useAtomSet, useAtomValue } from '@effect/atom-react'
import { useLayoutEffect, useMemo, useRef } from 'react'
import type { Place } from '../shared/domain.ts'
import { isPage } from '../shared/rpc/files.ts'
import { walkTabs } from './arrows.ts'
import { Boundary, NotShown } from './Boundary.tsx'
import { useCall } from './call.ts'
import { scopeAtom } from './changes.ts'
import { MatchList, SearchBox, SearchResults, walkResults } from './files/FileSearch.tsx'
import { FileTree } from './files/FileTree.tsx'
import { FileView } from './files/FileView.tsx'
import { ActiveHalf, useHalfCommands } from './files/half.ts'
import { isMarkdown } from './files/headings.ts'
import { Refused, Replace, ReplaceOutcome } from './files/Replace.tsx'
import { replacingAtom } from './files/replacing.ts'
import {
  browsingAtom,
  comparedAtom,
  folderAtom,
  inHalf,
  isTable,
  previewAtom,
  queryAtom,
  quickOpenAtom,
  searchFolderAtom,
  tabsAtom,
  unsavedAtom,
  writtenAtom,
} from './files/state.ts'
import { allOpen, folderToTell, type Half, halvesOf, nameOf, show, switchHalf } from './files/tabs.ts'
import { type Buffers, useBuffers } from './files/useBuffers.ts'
import { useFileActions } from './files/useFileActions.ts'
import { blamingAtom, historyOfAtom, shownCommitAtom } from './history.ts'
import { IconButton } from './Icon.tsx'
import { documentStateAtom } from './language/documents.ts'
import { OpenDocuments } from './language/OpenDocuments.tsx'
import { Outside } from './language/Outside.tsx'
import { foundAtom } from './language/state.ts'
import { showPanelAtom } from './ui.ts'

const Tab = (props: {
  readonly file: string
  readonly path: string
  /** Set when another open file has the same name. */
  readonly folder: string | null
  readonly shown: boolean
  readonly isSplit: boolean
  readonly onShow: () => void
  readonly onClose: () => void
  readonly onMenu: () => void
}) => {
  const { isSplit, path, shown } = props
  const unsaved = useAtomValue(unsavedAtom(props.file))
  const element = useRef<HTMLDivElement>(null)
  // Again when split: a half has less room, which can hide it.
  useLayoutEffect(() => {
    if (shown) element.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [shown, isSplit])
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: more ways to reach what its buttons and the palette do.
    <div
      ref={element}
      className={`flex shrink-0 items-center rounded ${shown ? 'bg-line' : 'text-muted hover:text-text'}`}
      onAuxClick={({ button }) => button === 1 && props.onClose()}
      onContextMenu={(event) => {
        event.preventDefault()
        props.onMenu()
      }}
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
const TreeToggle = ({ isSplit }: { readonly isSplit: boolean }) => {
  const [browsing, setBrowsing] = useAtom(browsingAtom)
  return (
    <span className={`flex ${layoutOf(isSplit).toggle}`}>
      <IconButton icon="tree" label="All files" aria-pressed={browsing} onClick={() => setBrowsing(!browsing)} />
    </span>
  )
}

/** `drawn` says which file, and in which half. */
const PreviewToggle = ({ drawn, path }: { readonly drawn: string; readonly path: string }) => {
  const [preview, setPreview] = useAtom(previewAtom(drawn))
  const setAgainst = useAtomSet(comparedAtom(drawn))
  const label = isTable(path) ? 'Table' : 'Preview'
  if (!isTable(path) && !/\.(md|markdown|svg)$/i.test(path)) return null
  return (
    <IconButton
      icon={isTable(path) ? 'table' : 'eye'}
      label={label}
      title={label}
      aria-pressed={preview}
      onClick={() => {
        setPreview(!preview)
        setAgainst(null)
      }}
    />
  )
}

const HistoryButtons = ({ path, place }: { readonly place: Place; readonly path: string }) => {
  const [blaming, setBlaming] = useAtom(blamingAtom)
  const setHistoryOf = useAtomSet(historyOfAtom(place))
  const setShown = useAtomSet(shownCommitAtom(place))
  const setScope = useAtomSet(scopeAtom)
  const showPanel = useAtomSet(showPanelAtom)
  const showHistory = () => {
    setHistoryOf(path)
    setShown(null)
    setScope('history')
    showPanel('changes')
  }
  useHalfCommands([
    { id: 'blame', title: blaming ? 'Hide blame' : 'Show blame', showsEditor: true, run: () => setBlaming(!blaming) },
    { id: 'file-history', run: showHistory },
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

/** What is in a file, to go there. Only where something knows that. */
const OutlineButton = ({ file, path }: { readonly file: string; readonly path: string }) => {
  const setQuickOpen = useAtomSet(quickOpenAtom)
  const state = useAtomValue(documentStateAtom(file))
  if (!isMarkdown(path) && !state?.servers?.length) return null
  return <IconButton icon="outline" label="Outline" title="Outline" onClick={() => setQuickOpen('@')} />
}

/** What can be done with the file in the half where the user works. */
const useViewCommands = (place: Place, path: string, isSplit: boolean) => {
  const { compareWithBase, compareWithClipboard, compareWithFile, openBeside } = useFileActions(place)
  const setTabs = useAtomSet(tabsAtom(useAtomValue(folderAtom(place))))
  useHalfCommands([
    { id: 'open-beside', run: () => openBeside(path) },
    ...(isSplit ? [{ id: 'other-half' as const, showsEditor: true as const, run: () => setTabs(switchHalf) }] : []),
    { id: 'compare-file', run: () => compareWithFile(path) },
    { id: 'compare-clipboard', run: () => void compareWithClipboard(path) },
    { id: 'compare-base', run: () => compareWithBase(path) },
  ])
}

const HalfView = (props: {
  readonly place: Place
  readonly buffers: Buffers
  readonly half: Half
  readonly isSplit: boolean
}) => {
  const { buffers, half, isSplit, place } = props
  const { open, shown, side } = half
  const folder = useAtomValue(folderAtom(place))
  const file = `${folder}/${shown}`
  const setTabs = useAtomSet(tabsAtom(folder))
  const preview = useAtomValue(previewAtom(inHalf(side, file)))
  const { run } = useFileActions(place)
  const call = useCall()
  useHalfCommands([
    { id: 'close-file', run: () => void buffers.close(shown) },
    { id: 'close-others', run: () => buffers.closeAll(shown) },
    { id: 'close-all', run: () => buffers.closeAll(null) },
  ])
  const openMenu = async (path: string) => {
    const action = await window.bridge.fileMenu('tab')
    if (action === 'closeOthers') buffers.closeAll(path)
    else if (action === 'closeAll') buffers.closeAll(null)
    else run(action, path)
  }
  useViewCommands(place, shown, isSplit)
  const names = Map.groupBy(open, nameOf)
  return (
    <>
      <div
        className={`flex h-9 shrink-0 items-center gap-1 border-b border-line px-2 ${half.isActive ? '' : 'text-muted'}`}
      >
        {side === 'left' || !isSplit ? <TreeToggle isSplit={isSplit} /> : null}
        <div
          role="tablist"
          aria-label="Open files"
          onKeyDown={walkTabs}
          className="flex min-w-0 flex-1 gap-1 overflow-x-auto [scrollbar-width:none]"
        >
          {open.map((path) => (
            <Tab
              key={path}
              path={path}
              file={`${folder}/${path}`}
              folder={
                (names.get(nameOf(path))?.length ?? 0) > 1
                  ? folderToTell(
                      path,
                      open.filter((other) => nameOf(other) === nameOf(path)),
                    ) || '.'
                  : null
              }
              shown={path === shown}
              isSplit={isSplit}
              onShow={() => setTabs((tabs) => show(tabs, path))}
              onClose={() => void buffers.close(path)}
              onMenu={() => void openMenu(path)}
            />
          ))}
        </div>
        <HistoryButtons place={place} path={shown} />
        <OutlineButton file={file} path={shown} />
        {isPage(shown) && (
          <IconButton
            icon="globe"
            label="Open in browser"
            title="Open in browser"
            onClick={() => void call((client) => client('OpenOutside', { place, path: shown }))}
          />
        )}
        <PreviewToggle key={`${side} ${file}`} drawn={inHalf(side, file)} path={shown} />
      </div>
      <Boundary of={`${file} ${preview}`} instead={(why) => <NotShown why={why} />}>
        <FileView key={file} place={place} path={shown} side={side} buffers={buffers} />
      </Boundary>
    </>
  )
}

const OpenFiles = ({ buffers, place }: { readonly place: Place; readonly buffers: Buffers }) => {
  const [tabs, setTabs] = useAtom(tabsAtom(useAtomValue(folderAtom(place))))
  const halves = halvesOf(tabs)
  return (
    <>
      <OpenDocuments place={place} open={allOpen(tabs)} shown={halves.map(({ shown }) => shown)} />
      <div className="@container/halves min-h-0 flex-1">
        <div className="flex h-full flex-col @min-[560px]/halves:flex-row">
          {halves.map((half) => {
            const enter = () => {
              if (!half.isActive) setTabs(switchHalf)
            }
            return (
              <section
                key={half.side}
                data-active={half.isActive || undefined}
                aria-label={halves.length > 1 ? `${half.side === 'left' ? 'Left' : 'Right'} half` : undefined}
                className="flex min-h-0 min-w-0 flex-1 flex-col not-first:border-t not-first:border-line @min-[560px]/halves:not-first:border-t-0 @min-[560px]/halves:not-first:border-l"
                onFocusCapture={enter}
                onPointerDownCapture={enter}
              >
                <ActiveHalf value={half.isActive}>
                  <HalfView place={place} buffers={buffers} half={half} isSplit={halves.length > 1} />
                </ActiveHalf>
              </section>
            )
          })}
        </div>
      </div>
    </>
  )
}

const TOP = { line: 0, character: 0 }
/** What an agent wrote outside the folder. */
const WrittenFile = ({ place }: { readonly place: Place }) => {
  const [written, setWritten] = useAtom(writtenAtom)
  const call = useCall()
  const file = useMemo(() => written && { ...written, position: TOP }, [written])
  if (!file) return null
  return (
    <Outside
      label="File"
      place={place}
      file={file}
      mayFocus={file.mayFocus}
      onClose={() => setWritten(null)}
      onReveal={() => void call((client) => client('RevealWritten', file.of))}
      {...(isPage(file.path) && { onOpenPage: () => void call((client) => client('OpenWritten', file.of)) })}
    />
  )
}

/** The tree is next to the files where there is room for both: two files need more of it. */
const LAYOUTS = {
  one: {
    toggle: '@min-[600px]/files:hidden',
    tree: '@max-[600px]/files:flex-1 @min-[600px]/files:w-[clamp(13rem,32%,20rem)] @min-[600px]/files:shrink-0 @min-[600px]/files:border-r',
    hidden: '@max-[600px]/files:hidden',
  },
  two: {
    toggle: '@min-[900px]/files:hidden',
    tree: '@max-[900px]/files:flex-1 @min-[900px]/files:w-[clamp(13rem,24%,20rem)] @min-[900px]/files:shrink-0 @min-[900px]/files:border-r',
    hidden: '@max-[900px]/files:hidden',
  },
}
const layoutOf = (isSplit: boolean) => LAYOUTS[isSplit ? 'two' : 'one']

export const FilesPanel = ({ place }: { readonly place: Place }) => {
  const folder = useAtomValue(folderAtom(place))
  const { other, shown } = useAtomValue(tabsAtom(folder))
  const written = useAtomValue(writtenAtom)?.folder === folder
  const isShown = shown !== null || written
  const layout = layoutOf(other !== undefined)
  const browsing = useAtomValue(browsingAtom)
  const query = useAtomValue(queryAtom)
  const { ignored } = useAtomValue(searchFolderAtom(folder))
  const replacing = useAtomValue(replacingAtom) && !ignored
  const buffers = useBuffers(place)
  const [listed, setFound] = useAtom(foundAtom(folder))
  const found = listed?.query === query ? listed : null
  return (
    <div className="@container/files min-h-0 flex-1">
      <div className="flex h-full">
        {/* biome-ignore lint/a11y/noStaticElementInteractions: only moves the focus between what is in it. */}
        <div
          className={`flex min-w-0 flex-col ${
            !isShown ? 'flex-1' : `border-line ${layout.tree} ${browsing ? '' : layout.hidden}`
          }`}
          onKeyDown={walkResults}
        >
          <div className="flex min-h-9 shrink-0 items-center gap-1 px-2 py-0.5">
            {isShown && <TreeToggle isSplit={other !== undefined} />}
            <SearchBox place={place} onQuery={() => setFound(null)} />
          </div>
          <ReplaceOutcome place={place} buffers={buffers} />
          {found ? (
            <section aria-label="Found" className="min-h-0 flex-1 overflow-y-auto pb-2 text-xs">
              <div className="flex items-center pr-2 pl-3">
                <p role="status" className="min-w-0 flex-1 truncate text-muted" title={found.title}>
                  {found.title}
                </p>
                {found.undo && (
                  <button type="button" className="px-1.5 py-1 text-accent hover:underline" onClick={found.undo}>
                    Undo
                  </button>
                )}
                {/* Where the keyboard is after a rename in the tree: Enter goes back there. */}
                <IconButton data-start icon="close" label="Close the list" onClick={() => setFound(null)} />
              </div>
              <div className="px-3">
                {!found.complete && (
                  <p role="alert" className="text-warn">
                    May be incomplete
                  </p>
                )}
                <Refused refused={found.refused} />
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
        {isShown && (
          <div className={`flex min-w-0 flex-1 flex-col ${browsing ? layout.hidden : ''}`}>
            {written ? <WrittenFile place={place} /> : <OpenFiles place={place} buffers={buffers} />}
          </div>
        )}
      </div>
    </div>
  )
}
