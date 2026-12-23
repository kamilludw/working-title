/** The open files of a folder, by relative path. */
export interface Tabs {
  readonly open: ReadonlyArray<string>
  readonly shown: string | null
  /** Newest first, also after closing. */
  readonly recent: ReadonlyArray<string>
}
export const NO_TABS: Tabs = { open: [], shown: null, recent: [] }

const MAX_RECENT = 30

export const show = ({ open, recent }: Tabs, path: string): Tabs => ({
  open: open.includes(path) ? open : [...open, path],
  shown: path,
  recent: [path, ...recent.filter((other) => other !== path)].slice(0, MAX_RECENT),
})

/** Shows the neighbour of a closed file. */
export const close = (tabs: Tabs, path: string): Tabs => {
  const at = tabs.open.indexOf(path)
  const open = tabs.open.filter((other) => other !== path)
  return { ...tabs, open, shown: tabs.shown === path ? (open[at] ?? open.at(-1) ?? null) : tabs.shown }
}

/** Whether `path` is `folder` or in it. */
export const isIn = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`)

/** Where `path` is after `from` became `to`. */
export const movedPath = (path: string, from: string, to: string) =>
  isIn(path, from) ? to + path.slice(from.length) : path

export const move = ({ open, recent, shown }: Tabs, from: string, to: string): Tabs => ({
  // A file that is gone may still have a tab with the new name.
  open: [...new Set(open.map((path) => movedPath(path, from, to)))],
  shown: shown === null ? null : movedPath(shown, from, to),
  recent: [...new Set(recent.map((path) => movedPath(path, from, to)))],
})

export const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1)
export const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')))
export const within = (folder: string, name: string) => (folder === '' ? name : `${folder}/${name}`)
/** The folders above `path`, outermost first. */
export const foldersAbove = (path: string) =>
  path
    .split('/')
    .slice(0, -1)
    .map((_, index, parts) => parts.slice(0, index + 1).join('/'))
