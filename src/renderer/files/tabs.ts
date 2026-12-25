/** Files that are open in one place, one of them on screen. */
interface Files {
  readonly open: ReadonlyArray<string>
  readonly shown: string
}
/** The open files of a folder, by relative path. `open` and `shown` are those of the half that the user works in. */
export interface Tabs {
  readonly open: ReadonlyArray<string>
  readonly shown: string | null
  /** Newest first, also after closing. */
  readonly recent: ReadonlyArray<string>
  /** The other half, while the editor is split. */
  readonly other?: Files | undefined
  /** Whether the user works in the right half. It stays the right one when the left is closed. */
  readonly isRight?: boolean
}
export const NO_TABS: Tabs = { open: [], shown: null, recent: [] }

const MAX_RECENT = 30

export const show = (tabs: Tabs, path: string): Tabs => ({
  ...tabs,
  open: tabs.open.includes(path) ? tabs.open : [...tabs.open, path],
  shown: path,
  recent: [path, ...tabs.recent.filter((other) => other !== path)].slice(0, MAX_RECENT),
})

/** Goes on in the other half, if there is one. */
export const switchHalf = (tabs: Tabs): Tabs => {
  const { isRight = false, open, other, recent, shown } = tabs
  return other && shown !== null ? { ...other, recent, isRight: !isRight, other: { open, shown } } : tabs
}

/** Shows a file in the other half, which is made on the right if there is none, and goes on there. */
export const showBeside = (tabs: Tabs, path: string): Tabs => {
  const { open, other, recent, shown } = tabs
  if (other) return show(switchHalf(tabs), path)
  if (shown === null) return show(tabs, path)
  return show({ open: [], shown: null, recent, isRight: true, other: { open, shown } }, path)
}

export type Side = 'left' | 'right'
export const sideOf = ({ isRight }: Tabs): Side => (isRight ? 'right' : 'left')
/** One half of the editor, or all of it while that isn't split. */
export interface Half extends Files {
  readonly side: Side
  /** Whether the user works here. */
  readonly isActive: boolean
}
/** What is on screen, from left to right. */
export const halvesOf = (tabs: Tabs): ReadonlyArray<Half> => {
  const { isRight, open, other, shown } = tabs
  if (shown === null) return []
  const active = { open, shown, side: sideOf(tabs), isActive: true }
  if (!other) return [active]
  const beside = { ...other, side: isRight ? 'left' : 'right', isActive: false } as const
  return isRight ? [beside, active] : [active, beside]
}
/** Every open file once. */
export const allOpen = ({ open, other }: Tabs) => [...new Set([...open, ...(other?.open ?? [])])]

/** Shows the neighbour of a closed file. Null when there is no file left. */
const without = ({ open, shown }: Files, path: string): Files | null => {
  const at = open.indexOf(path)
  const left = open.filter((other) => other !== path)
  const next = shown === path ? (left[at] ?? left.at(-1)) : shown
  return next === undefined ? null : { open: left, shown: next }
}
/** Closes a file in the half that the user works in. Without files, that half goes. */
export const close = (tabs: Tabs, path: string): Tabs => {
  const { open, other, recent, shown } = tabs
  if (shown === null) return tabs
  const left = without({ open, shown }, path)
  if (left) return { ...tabs, ...left }
  return other ? { ...other, recent, isRight: !tabs.isRight } : { open: [], shown: null, recent }
}
/** Closes a file in both halves. */
export const forget = (tabs: Tabs, path: string): Tabs => {
  const { other, ...rest } = tabs
  const kept = other && without(other, path)
  return close(kept ? { ...rest, other: kept } : rest, path)
}

/** Whether `path` is `folder` or in it. */
export const isIn = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`)

/** Where `path` is after `from` became `to`. */
export const movedPath = (path: string, from: string, to: string) =>
  isIn(path, from) ? to + path.slice(from.length) : path

export const move = (tabs: Tabs, from: string, to: string): Tabs => {
  const moved = (path: string) => movedPath(path, from, to)
  // A file that is gone may still have a tab with the new name.
  const all = (paths: ReadonlyArray<string>) => [...new Set(paths.map(moved))]
  const { open, other, recent, shown } = tabs
  return {
    ...tabs,
    open: all(open),
    shown: shown === null ? null : moved(shown),
    recent: all(recent),
    ...(other && { other: { open: all(other.open), shown: moved(other.shown) } }),
  }
}

export const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1)
export const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')))
/** The nearest folder that none of the `others`, files of the same name, has in that place. All of them when each is shared. */
export const folderToTell = (path: string, others: ReadonlyArray<string>) => {
  const above = (of: string) => parentOf(of).split('/').reverse()
  const theirs = others.filter((other) => other !== path).map(above)
  return above(path).find((name, at) => theirs.every((folders) => folders[at] !== name)) ?? parentOf(path)
}
/** Null outside of one: macOS has `/Users/Shared` for all users. */
export const homeOf = (path: string) => /^\/(?:Users|home)\/(?!Shared(?:\/|$))[^/]+(?=\/|$)/.exec(path)?.[0] ?? null
/** An absolute path, from `~` when it is in a home folder. */
export const fromHome = (path: string) => {
  const home = homeOf(path)
  return home === null ? path : `~${path.slice(home.length)}`
}
export const within = (folder: string, name: string) => (folder === '' ? name : `${folder}/${name}`)
/** The folders above `path`, outermost first. */
export const foldersAbove = (path: string) =>
  path
    .split('/')
    .slice(0, -1)
    .map((_, index, parts) => parts.slice(0, index + 1).join('/'))
