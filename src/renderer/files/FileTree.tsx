import { useAtom, useAtomSet, useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { type KeyboardEvent, type MouseEvent, useId, useLayoutEffect, useRef, useState } from 'react'
import type { Place } from '../../shared/domain.ts'
import type { FileKind, SearchFolder } from '../../shared/rpc/files.ts'
import { messageOf, useCall } from '../call.ts'
import { Icon } from '../Icon.tsx'
import { movingAtom } from '../language/state.ts'
import { useMove } from '../language/useMove.ts'
import { openFile } from '../openFile.ts'
import { RenameInput } from '../RenameInput.tsx'
import { expandedAtom, folderAtom, type Row, searchFolderAtom, searchWantedAtom, treeAtom } from './state.ts'
import { foldersAbove, isIn, parentOf, within } from './tabs.ts'
import type { Buffers } from './useBuffers.ts'
import { useFileActions } from './useFileActions.ts'

/** What the user is giving a name. */
type Naming =
  | { readonly _tag: 'Rename'; readonly path: string }
  | { readonly _tag: 'New'; readonly kind: FileKind; readonly folder: string }

const indent = (level: number) => ({ paddingLeft: `${level * 12 - 4}px` })
const HEIGHT = 24
/** `h-6` is `HEIGHT`. */
const ROW = 'flex h-6 w-full items-center gap-1.5 pr-2 whitespace-nowrap'

const RowIcon = ({ expanded, kind }: { readonly kind: FileKind; readonly expanded: boolean }) => (
  <span className="flex shrink-0 items-center gap-1 text-muted">
    <Icon name="chevron" className={`${kind === 'file' ? 'invisible' : ''} ${expanded ? 'rotate-90' : ''} size-3!`} />
    <Icon name={kind === 'file' ? 'files' : 'folder'} />
  </span>
)

/** More rows than any window has room for. Only these are drawn: `node_modules` has thousands. */
const DRAWN = Math.ceil(window.screen.height / HEIGHT) + 40

export const FileTree = (props: {
  readonly place: Place
  readonly shown: string | null
  readonly buffers: Buffers
}) => {
  const { buffers, place, shown } = props
  const call = useCall()
  const { run } = useFileActions(place)
  const move = useMove(place, buffers)
  const result = useAtomValue(treeAtom(place))
  const folder = useAtomValue(folderAtom(place))
  const [expanded, setExpanded] = useAtom(expandedAtom(folder))
  const moving = useAtomValue(movingAtom(folder))
  const setSearched = useAtomSet(searchFolderAtom(folder))
  const setSearchWanted = useAtomSet(searchWantedAtom)
  const [marked, setMarked] = useState(shown)
  const [naming, setNaming] = useState<Naming | null>(null)
  const tree = useRef<HTMLDivElement>(null)
  const [scrolledTo, setScrolledTo] = useState(0)
  const id = useId()
  const typed = useRef({ text: '', at: 0 })
  const rows = AsyncResult.getOrElse(result, (): ReadonlyArray<Row> => [])
  /** The first row that is drawn. Closing a folder can leave fewer than were scrolled past. */
  const from = Math.max(0, Math.min(scrolledTo, rows.length - DRAWN))
  const at = rows.findIndex(({ path }) => path === marked)

  // A file that was opened from elsewhere.
  const [before, setBefore] = useState(shown)
  if (shown !== before) {
    setBefore(shown)
    if (shown !== null) setMarked(shown)
  }
  const isThere = at !== -1
  useLayoutEffect(() => {
    const element = tree.current
    if (!element || at === -1) return
    const [top, room] = [at * HEIGHT, element.clientHeight - 2 * HEIGHT]
    if (top < element.scrollTop) element.scrollTop = top
    else if (top > element.scrollTop + room) element.scrollTop = top - room
    // Not when rows above it come or go: the user may be reading somewhere else.
  }, [marked, isThere])

  const expand = (path: string, open: boolean) =>
    setExpanded(open ? [...new Set([...expanded, path])] : expanded.filter((other) => other !== path))
  const activate = ({ expanded, kind, path }: Row) => {
    setMarked(path)
    if (kind === 'folder') expand(path, !expanded)
    else openFile(place, path)
  }
  const startNew = (kind: FileKind, folder: string) => {
    if (folder !== '') setExpanded([...new Set([...expanded, ...foldersAbove(`${folder}/x`)])])
    setNaming({ _tag: 'New', kind, folder })
  }
  const startRename = (path: string) => {
    // The path would be another one by the time that this is done.
    const isMoving = [...moving.keys()].some((other) => isIn(path, other) || isIn(other, path))
    if (!isMoving) setNaming({ _tag: 'Rename', path })
  }
  const trash = async (path: string) => {
    if (!(await call((client) => client('TrashFile', { place, path })))) return
    buffers.removed(path)
    const from = rows.findIndex((row) => row.path === path)
    const next = rows.slice(from).find((row) => !isIn(row.path, path)) ?? rows[from - 1]
    setMarked(next?.path ?? null)
  }
  const name = async (value: string | null) => {
    setNaming(null)
    if (value === null || !naming) return
    if (naming._tag === 'Rename') {
      const { path } = naming
      const to = within(parentOf(path), value)
      if (!buffers.isFree(to)) return
      if (await move(path, to)) setMarked(to)
      return
    }
    const { folder, kind } = naming
    const path = within(folder, value)
    if (!(await call((client) => client('CreateFile', { place, path, kind })))) return
    if (kind === 'file') openFile(place, path)
    else setExpanded([...new Set([...expanded, ...foldersAbove(`${path}/x`)])])
    setMarked(path)
  }
  const searchIn = (folder: SearchFolder) => {
    setSearched(folder)
    setSearchWanted(true)
  }
  /** `row` is null for the empty space below, which stands for the folder that holds everything. */
  const showMenu = async (event: MouseEvent, row: Row | null) => {
    event.preventDefault()
    event.stopPropagation()
    const path = row?.path ?? ''
    if (row) setMarked(path)
    const folder = row?.kind === 'folder' ? path : parentOf(path)
    const action = await window.bridge.fileMenu(row?.kind ?? 'root')
    switch (action) {
      case 'search':
        return searchIn({ path, ignored: row?.ignored ?? false })
      case 'newFile':
        return startNew('file', folder)
      case 'newFolder':
        return startNew('folder', folder)
      case 'rename':
        return startRename(path)
      case 'trash':
        return trash(path)
      default:
        return run(action, path)
    }
  }

  const onKeyDown = (event: KeyboardEvent) => {
    // The name field is in here too.
    if (event.target !== event.currentTarget || event.ctrlKey || event.altKey) return
    const row = rows[at]
    const { key } = event
    if (event.metaKey) {
      if (key !== 'Backspace' || !row) return
      event.preventDefault()
      // The next row is marked by then.
      if (!event.repeat) void trash(row.path)
      return
    }
    const go = (to: number) => setMarked(rows[Math.max(0, Math.min(to, rows.length - 1))]?.path ?? null)
    if (key === 'ArrowDown') go(at + 1)
    else if (key === 'ArrowUp') go(at - 1)
    else if (key === 'Home') go(0)
    else if (key === 'End') go(rows.length)
    else if (key === 'F2' && row) startRename(row.path)
    else if ((key === 'Enter' || key === ' ') && row) event.repeat || activate(row)
    else if (key === 'ArrowRight' && row?.kind === 'folder') {
      if (row.expanded) go(at + 1)
      else expand(row.path, true)
    } else if (key === 'ArrowLeft' && row) {
      if (row.expanded) expand(row.path, false)
      else if (row.level > 1) setMarked(parentOf(row.path))
    } else if (key.length === 1) {
      const now = Date.now()
      typed.current = { text: (now - typed.current.at < 700 ? typed.current.text : '') + key.toLowerCase(), at: now }
      const { text } = typed.current
      // A second letter may still mean the same row.
      const from = text.length === 1 ? at + 1 : Math.max(at, 0)
      const found = [...rows.slice(from), ...rows.slice(0, from)].find(({ name }) =>
        name.toLowerCase().startsWith(text),
      )
      if (found) setMarked(found.path)
    } else return
    event.preventDefault()
  }

  const field = (value: string) => <RenameInput name={value} focusAfter={tree} onDone={(name_) => void name(name_)} />
  const newRow = (level: number) =>
    naming?._tag === 'New' && (
      <div className={ROW} style={indent(level)}>
        <RowIcon kind={naming.kind} expanded={false} />
        {field('')}
      </div>
    )
  if (AsyncResult.isFailure(result)) return <p className="p-3 text-bad">{messageOf(result.cause)}</p>
  return (
    <div
      ref={tree}
      data-start
      role="tree"
      aria-label="Files"
      aria-activedescendant={isThere ? `${id}-${at}` : undefined}
      tabIndex={0}
      className="group min-h-0 flex-1 overflow-y-auto py-1 text-[13px]"
      style={{ outline: 'none' }}
      onKeyDown={onKeyDown}
      onFocus={() => marked === null && setMarked(rows[0]?.path ?? null)}
      onContextMenu={(event) => void showMenu(event, null)}
      // In steps, or every bit of scrolling would draw everything again.
      onScroll={({ currentTarget }) =>
        setScrolledTo(Math.max(0, Math.floor(currentTarget.scrollTop / HEIGHT / 10) * 10 - 10))
      }
    >
      {naming?._tag === 'New' && naming.folder === '' && newRow(1)}
      <div style={{ height: from * HEIGHT }} />
      {rows.slice(from, from + DRAWN).map((row, offset) => {
        const index = from + offset
        const { expanded, ignored, kind, level, name, path, refusal } = row
        return (
          <div key={path} role="none">
            {/* biome-ignore lint/a11y/useKeyWithClickEvents: the tree has the focus and the keys. */}
            <div
              id={`${id}-${index}`}
              role="treeitem"
              tabIndex={-1}
              aria-level={level}
              aria-selected={path === shown}
              aria-expanded={kind === 'folder' ? expanded : undefined}
              aria-busy={moving.has(path)}
              title={path}
              className={`${ROW} cursor-default hover:bg-panel aria-selected:bg-line ${
                index === at ? 'group-focus:outline-2 group-focus:-outline-offset-2 group-focus:outline-accent' : ''
              }`}
              style={indent(level)}
              onClick={({ target }) => {
                if (target instanceof HTMLInputElement) return
                tree.current?.focus()
                activate(row)
              }}
              onContextMenu={(event) => void showMenu(event, row)}
            >
              <RowIcon kind={kind} expanded={expanded} />
              {naming?._tag === 'Rename' && naming.path === path ? (
                field(name)
              ) : (
                <span
                  className={`truncate ${ignored ? 'text-muted' : ''} ${moving.has(path) ? 'motion-safe:animate-pulse' : ''}`}
                >
                  {moving.get(path) ?? name}
                </span>
              )}
              {refusal !== null && (
                <span className="min-w-0 flex-1 truncate text-xs text-muted" title={refusal}>
                  {refusal}
                </span>
              )}
            </div>
            {naming?._tag === 'New' && naming.folder === path && newRow(level + 1)}
          </div>
        )
      })}
      <div style={{ height: Math.max(0, rows.length - from - DRAWN) * HEIGHT }} />
    </div>
  )
}
