import type { EditorState } from '@codemirror/state'
import { Effect, Result, Stream } from 'effect'
import { AsyncResult, Atom, type AtomRegistry } from 'effect/reactivity'
import type { Place, ProjectId, Workspace } from '../../shared/domain.ts'
import { type FileKind, type SearchOptions, WHOLE, type Written } from '../../shared/rpc/files.ts'
import type { VersionOf } from '../../shared/rpc/versions.ts'
import { again } from '../again.ts'
import { askForFocus } from '../areas.ts'
import { Backend, workspaceAtom } from '../backend.ts'
import { messageOf } from '../call.ts'
import type { Shown } from '../openFile.ts'
import { keep, keptKeys } from '../storage.ts'
import type { Trail } from '../trail.ts'
import { saved, showPanelAtom } from '../ui.ts'
import { whileVisible } from '../visible.ts'
import { baseOf, type Draft, isUnsaved, restored } from './buffer.ts'
import { allOpen, isIn, movedPath, NO_TABS, nameOf, type Side, show, type Tabs, within } from './tabs.ts'

/** What a file can be compared with. */
export type Against =
  | { readonly _tag: 'File'; readonly path: string }
  /** The same file, as somebody else has written it. */
  | { readonly _tag: 'Disk'; readonly path: string }
  | { readonly _tag: 'Clipboard'; readonly text: string }
  | VersionOf

const folderIn = ({ projects, threads }: Workspace, { projectId, threadId }: Place) =>
  threads.find(({ id }) => id === threadId)?.worktree?.path ?? projects.find(({ id }) => id === projectId)?.path

/**
 * The folder of a place. What is open belongs to this and not to the place: two chats in one folder have the same files,
 * so they must have the same unsaved text too.
 */
export const folderAtom = Atom.family((place: Place) =>
  Atom.make((get) => {
    const workspace = get(workspaceAtom)
    return (AsyncResult.isSuccess(workspace) && folderIn(workspace.value, place)) || ''
  }),
)

/** A place in the folder that it works in now, for what must stay behind when a chat moves to another. */
export interface PlaceIn {
  readonly place: Place
  readonly folder: string
}
export const placeInAtom = Atom.family((place: Place) =>
  Atom.make((get): PlaceIn => ({ place, folder: get(folderAtom(place)) })),
)

export const tabsAtom = Atom.family((folder: string) => saved<Tabs>(`files-${folder}`, NO_TABS))
const NONE: ReadonlyArray<string> = []
/** The folders that are open in the tree. */
export const expandedAtom = Atom.family((folder: string) => saved(`folders-${folder}`, NONE))
/** Whether a narrow panel shows the tree instead of the open file. A wide one has room for both. */
export const browsingAtom = Atom.make(false).pipe(Atom.keepAlive)

const draftKey = (file: string) => `unsaved-${file}`
const readDraft = (file: string) => {
  try {
    const draft = localStorage.getItem(draftKey(file))
    return draft === null ? null : restored(nameOf(file), JSON.parse(draft) as Draft)
  } catch {
    return null
  }
}
const waiting = new Map<string, ReturnType<typeof setTimeout>>()
const drafts = new Map<string, EditorState>()
const writeDraft = (file: string) => {
  const buffer = drafts.get(file)
  clearTimeout(waiting.get(file))
  waiting.delete(file)
  drafts.delete(file)
  if (!buffer) return keep(draftKey(file), null)
  const { style, version } = baseOf(buffer)
  const draft: Draft = { text: buffer.doc.toString(), version, style }
  keep(draftKey(file), JSON.stringify(draft))
}
/** Soon, and not for every key: a file can be large. */
const keepDraft = (file: string, buffer: EditorState | null) => {
  if (buffer === null || !isUnsaved(buffer)) {
    drafts.delete(file)
    return writeDraft(file)
  }
  drafts.set(file, buffer)
  if (!waiting.has(file)) waiting.set(file, setTimeout(writeDraft, 300, file))
}
if (typeof window !== 'undefined')
  window.addEventListener('pagehide', () => {
    for (const file of [...drafts.keys()]) writeDraft(file)
  })

/** The editor of a file, by absolute path: its text, history and cursor. Null when it isn't open. */
export const bufferAtom = Atom.family((file: string) =>
  Atom.writable<EditorState | null, EditorState | null>(
    () => readDraft(file),
    (context, buffer) => {
      const before = context.get(bufferAtom(file))
      context.setSelf(buffer)
      if (buffer === null || before?.doc !== buffer.doc || baseOf(before) !== baseOf(buffer)) keepDraft(file, buffer)
    },
  ).pipe(Atom.keepAlive),
)
export const unsavedAtom = Atom.family((file: string) =>
  Atom.make((get) => {
    const buffer = get(bufferAtom(file))
    return buffer !== null && isUnsaved(buffer)
  }),
)
/** The open files of a folder with unsaved text, by relative path. */
export const unsavedInAtom = Atom.family((folder: string) =>
  Atom.make((get) => allOpen(get(tabsAtom(folder))).filter((path) => get(unsavedAtom(within(folder, path))))),
)
export const unsavedIn = (registry: AtomRegistry.AtomRegistry, folder: string) => registry.get(unsavedInAtom(folder))
/** What to ask the user about: another version that somebody else wrote. */
export const theirsAtom = Atom.family((file: string) =>
  Atom.make((get) => {
    const buffer = get(bufferAtom(file))
    return buffer && baseOf(buffer).theirs
  }),
)
export const isOpenAtom = Atom.family((file: string) => Atom.make((get) => get(bufferAtom(file)) !== null))
/** A file in one half of the editor: next to its text can be what that looks like. */
export const inHalf = (side: Side, file: string) => `${side}-${file}`
export const isTable = (path: string) => /\.(csv|tsv)$/i.test(path)
/** Whether a file is drawn, as Markdown, a picture or a table, instead of edited. By `inHalf`. */
export const previewAtom = Atom.family((key: string) => saved(`drawn-${key}`, isTable(key)))
/**
 * All that is kept of the files in these folders and whatever is inside, by absolute path, and `drawn` by `inHalf`. Not
 * what is in one of the `others` too, such as a project inside another.
 */
const keptIn = (
  registry: AtomRegistry.AtomRegistry,
  roots: ReadonlyArray<string>,
  others: ReadonlyArray<string> = [],
) => {
  const keys = keptKeys()
  const pathsOf = (start: string) =>
    keys.flatMap((key) => {
      const path = key.slice(start.length)
      return key.startsWith(start) && roots.some((root) => isIn(path, root)) ? path : []
    })
  const isFree = (file: string) => !others.some((other) => isIn(file, other))
  const folders = [...new Set([...roots, ...pathsOf('files-'), ...pathsOf('folders-')])].filter(
    // Those of a project inside another are its own.
    (folder) => !others.includes(folder),
  )
  // What is typed is only in the window at first, and stays there when the storage is full.
  const open = folders.flatMap((of) => allOpen(registry.get(tabsAtom(of))).map((path) => within(of, path)))
  return {
    folders,
    files: [...new Set([...open, ...pathsOf('unsaved-')])].filter(isFree),
    drawn: (['left', 'right'] as const).flatMap((side) =>
      pathsOf(`drawn-${inHalf(side, '')}`)
        .filter(isFree)
        .map((path) => ({ side, path })),
    ),
  }
}
/** After a folder got another path, unlike the `others`. What is open there already stays as it is. */
export const moveFiles = (
  registry: AtomRegistry.AtomRegistry,
  from: string,
  to: string,
  others: ReadonlyArray<string>,
) => {
  const inside = others.filter((other) => other !== from && isIn(other, from))
  const { drawn, files, folders } = keptIn(registry, [from], inside)
  const moved = (path: string) => movedPath(path, from, to)
  for (const file of files) {
    const buffer = registry.get(bufferAtom(file))
    if (!buffer || registry.get(bufferAtom(moved(file)))) continue
    registry.set(bufferAtom(moved(file)), buffer)
    registry.set(bufferAtom(file), null)
  }
  for (const folder of folders) {
    const tabs = registry.get(tabsAtom(folder))
    registry.update(tabsAtom(moved(folder)), (now) =>
      now.shown === null ? tabs : { ...now, open: [...new Set([...now.open, ...allOpen(tabs)])] },
    )
    registry.set(tabsAtom(folder), NO_TABS)
    const expanded = registry.get(expandedAtom(folder))
    registry.update(expandedAtom(moved(folder)), (now) => [...new Set([...now, ...expanded])])
    registry.set(expandedAtom(folder), NONE)
  }
  for (const { path, side } of drawn) {
    registry.set(previewAtom(inHalf(side, moved(path))), registry.get(previewAtom(inHalf(side, path))))
    registry.set(previewAtom(inHalf(side, path)), isTable(path))
  }
}
/** The files whose unsaved text `forgetFiles` would lose. */
export const unsavedOnlyIn = (
  registry: AtomRegistry.AtomRegistry,
  roots: ReadonlyArray<string>,
  others: ReadonlyArray<string>,
) => keptIn(registry, roots, others).files.filter((file) => registry.get(unsavedAtom(file)))
/** Closes all files in folders that no project has any more, also those with unsaved text. */
export const forgetFiles = (
  registry: AtomRegistry.AtomRegistry,
  roots: ReadonlyArray<string>,
  others: ReadonlyArray<string>,
) => {
  const { drawn, files, folders } = keptIn(registry, roots, others)
  for (const file of files) registry.set(bufferAtom(file), null)
  for (const folder of folders) {
    registry.set(tabsAtom(folder), NO_TABS)
    registry.set(expandedAtom(folder), NONE)
  }
  for (const { path, side } of drawn) registry.set(previewAtom(inHalf(side, path)), isTable(path))
}
/** Takes what is open along whenever a project gets another path, before anything is drawn with that. */
export const followProjects = (registry: AtomRegistry.AtomRegistry) => {
  let before: ReadonlyMap<ProjectId, string> = new Map()
  return registry.subscribe(
    workspaceAtom,
    (workspace) => {
      if (!AsyncResult.isSuccess(workspace)) return
      const { projects, threads } = workspace.value
      const paths = new Map(projects.map(({ id, path }) => [id, path]))
      // A worktree keeps its path, and a project inside another moves by itself.
      const others = [...before.values(), ...threads.flatMap(({ worktree }) => worktree?.path ?? [])]
      for (const [id, from] of before) {
        const to = paths.get(id)
        if (to !== undefined && to !== from) moveFiles(registry, from, to, others)
      }
      before = paths
    },
    { immediate: true },
  )
}
/** What an agent was asked to change there, until that is done or given up. By `inHalf`. */
export const wishAtom = Atom.family((_: string) => Atom.make('').pipe(Atom.keepAlive))
/** What a file is compared with there, instead of edited. */
export const comparedAtom = Atom.family((_: string) => Atom.make<Against | null>(null).pipe(Atom.keepAlive))

/** Whether long lines are wrapped, in prose and in code. */
/** Whether a language server formats a file before it is saved. */
export const formatOnSaveAtom = saved('format-on-save', false)
export const wrapAtom = saved('word-wrap', { prose: true, code: false })
export const kindOfText = (path: string) => (/\.(md|markdown|txt)$/i.test(path) ? 'prose' : 'code')

interface GoTo {
  readonly file: string
  readonly line: number | undefined
  readonly column: number | undefined
  /** The line as it was in a list, to find it where it is now. */
  readonly shown?: Shown | undefined
}
/** A file outside a folder, shown over the open ones there. */
export const writtenAtom = Atom.make<{
  readonly folder: string
  readonly of: Written
  readonly path: string
  readonly text: string
  readonly mayFocus: () => boolean
} | null>(null).pipe(Atom.keepAlive)

/** Shows a file that has something to say, also when one from outside the folder is over it. */
export const bringUp = (registry: AtomRegistry.AtomRegistry, folder: string, path: string) => {
  registry.update(tabsAtom(folder), (tabs) => show(tabs, path))
  registry.update(writtenAtom, (written) => (written?.folder === folder ? null : written))
}

/** The same where the user waits for it: also from behind the file list, another panel or a terminal. */
export const bringOut = (registry: AtomRegistry.AtomRegistry, folder: string, path: string) => {
  bringUp(registry, folder, path)
  registry.set(browsingAtom, false)
  registry.set(showPanelAtom, 'files')
}

/** Where to go in a file, once that is shown. */
export const goToAtom = Atom.writable<(GoTo & { readonly mayFocus: () => boolean }) | null, GoTo | null>(
  () => null,
  (context, goTo) => {
    if (goTo) context.set(writtenAtom, null)
    context.setSelf(goTo && { ...goTo, mayFocus: askForFocus() })
  },
).pipe(Atom.keepAlive)

/** A place in a file: its line as it was then, and the cursor in it. Without a line, the file as it was left. */
interface Spot {
  readonly path: string
  readonly line: number | undefined
  readonly shown: Shown | undefined
}
/** Where the user was in the files of a folder before each jump. `now` is only known when it is left. */
export const jumpsAtom = Atom.family((_folder: string) =>
  Atom.make<Trail<Spot | null>>({ back: [], now: null, forward: [] }).pipe(Atom.keepAlive),
)

export interface Row {
  readonly path: string
  readonly name: string
  readonly kind: FileKind
  readonly ignored: boolean
  /** From 1. */
  readonly level: number
  readonly expanded: boolean
  /** Why it can't show what is in it. */
  readonly refusal: string | null
}
const entriesAtom = Atom.family((of: { readonly place: Place; readonly path: string }) => {
  const told = Backend.runtime.atom((get) => {
    // A chat can move to another folder.
    get(folderAtom(of.place))
    return again(Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchFolder', of)))))(get)
  })
  return Atom.make((get) =>
    AsyncResult.flatMap(
      get(told),
      Result.match({
        onSuccess: (entries) => AsyncResult.success(entries),
        onFailure: (error) => AsyncResult.fail(error),
      }),
    ),
  )
})
/** The tree as lines from top to bottom. Follows the disk for the folders that are open. */
export const treeAtom = Atom.family((place: Place) =>
  Atom.make((get): AsyncResult.AsyncResult<ReadonlyArray<Row>, unknown> => {
    const expanded = new Set(get(expandedAtom(get(folderAtom(place)))))
    const rowsOf = (folder: string, level: number, ignored: boolean): ReadonlyArray<Row> =>
      AsyncResult.getOrElse(get(entriesAtom({ place, path: folder })), () => []).flatMap((entry) => {
        const path = within(folder, entry.name)
        const expands = entry.kind === 'folder' && expanded.has(path)
        const inside = expands ? get(entriesAtom({ place, path })) : null
        const row = {
          path,
          name: entry.name,
          kind: entry.kind,
          ignored: ignored || entry.ignored,
          level,
          expanded: expands,
          refusal: inside && AsyncResult.isFailure(inside) ? messageOf(inside.cause) : null,
        }
        return row.expanded ? [row, ...rowsOf(path, level + 1, row.ignored)] : [row]
      })
    return AsyncResult.map(get(entriesAtom({ place, path: '' })), () => rowsOf('', 1, false))
  }),
)

export const queryAtom = Atom.make('').pipe(Atom.keepAlive)
/** Where the search looks, by the folder of the place. */
export const searchFolderAtom = Atom.family((_folder: string) => Atom.make(WHOLE).pipe(Atom.keepAlive))
export const optionsAtom = saved<SearchOptions>('search-options', { matchCase: false, wholeWord: false, regex: false })
/** Set to move the focus to the search box, which may have to be shown first. */
export const searchWantedAtom = Atom.make(false).pipe(Atom.keepAlive)
/** Searches again when the user or a file changes something, and stops the search before it. */
export const searchAtom = Atom.family((place: Place) =>
  Backend.runtime.atom((get) => {
    const folder = get(searchFolderAtom(get(folderAtom(place))))
    const payload = { place, folder, query: get(queryAtom), options: get(optionsAtom) }
    const search = Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchSearch', payload))))
    return Stream.unwrap(Effect.delay(Effect.succeed(again(whileVisible(search))(get)), '150 millis'))
  }),
)

/** Kept for a while, so that quick open and `@` have something to show at once while they ask again. It can be megabytes a chat. */
export const fileListAtom = Atom.family((place: Place) =>
  Backend.runtime
    .atom((get) => {
      get(folderAtom(place))
      return Effect.map(
        Backend.use((client) => client('ListFiles', { place })),
        (files) => files.split('\0').filter(Boolean),
      )
    })
    .pipe(Atom.setIdleTTL('10 minutes')),
)
/** What quick open starts with. Null while it is closed. */
export const quickOpenAtom = Atom.make<string | null>(null).pipe(Atom.keepAlive)
/** Set to let the user choose a file for something else than opening it. */
export const choosingAtom = Atom.make<{ readonly title: string; readonly choose: (path: string) => void } | null>(
  null,
).pipe(Atom.keepAlive)
