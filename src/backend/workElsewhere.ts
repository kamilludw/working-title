import { realpath, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { Effect } from 'effect'
import type { Item, ItemId, Project } from '../shared/domain.ts'
import { isInside } from './files/paths.ts'
import { tryGit } from './git/git.ts'
import { gitDirOf, sharedGitDir, topOf } from './worktrees/head.ts'

/** So many of the last steps count, and at least so many have to be there. */
const [LAST, LEAST, SHARE] = [10, 5, 0.8]

/** The folder that a command goes to first, as in `cd ../shop && make` or `git -C ../shop log`. */
const GOES_TO = /(?:^|&&|\|\||[;\n(])\s*(?:cd|git\s+-C)\s+(?:"([^"$`]+)"|'([^']+)'|([^\s;&|()"'$`]+))/

interface Step {
  readonly at: number | undefined
  readonly folders: ReadonlyArray<string>
}
/** The steps of the agent itself that name a folder, newest first. `cwd` is that of the chat. */
export const stepsIn = (items: ReadonlyArray<Item>, cwd: string): ReadonlyArray<Step> =>
  items
    .flatMap(({ at, content, status }): ReadonlyArray<Step> => {
      if (status === 'declined' || status === 'running') return []
      if (content._tag === 'FileChange')
        return [{ at, folders: content.changes.map(({ path }) => dirname(resolve(cwd, path))) }]
      if (content._tag !== 'Command') return []
      const [, double, single, bare] = GOES_TO.exec(content.command) ?? []
      const to = double ?? single ?? bare
      // One that stays where the shell already is only names that when it is elsewhere.
      if (to === undefined) return content.cwd === undefined ? [] : [{ at, folders: [content.cwd] }]
      return [{ at, folders: [resolve(content.cwd ?? cwd, to.replace(/^~(?=\/|$)/, homedir()))] }]
    })
    .reverse()

/** Of each step the repo that it was in, null when that says nothing. `own` is the chat's. */
export const mostlyIn = (
  steps: ReadonlyArray<{ readonly at: number | undefined; readonly repos: ReadonlyArray<string> }>,
  own: string,
): { readonly repo: string; readonly since: number } | null => {
  const last = steps.slice(0, LAST)
  if (last.length < LEAST || last.some(({ repos }) => repos.includes(own))) return null
  const counts = new Map<string, number>()
  for (const { repos } of last) {
    const [repo = ''] = repos
    if (repos.every((other) => other === repo)) counts.set(repo, (counts.get(repo) ?? 0) + 1)
  }
  const [most] = [...counts].toSorted(([, a], [, b]) => b - a)
  if (!most || most[1] < last.length * SHARE) return null
  const [repo] = most
  const since = last.findLast(({ repos }) => repos.includes(repo))?.at
  return since === undefined ? null : { repo, since }
}

/** The folder itself, or what is left of the way to it. */
const existing = async (folder: string): Promise<string> =>
  realpath(folder).catch(() => (folder === dirname(folder) ? folder : existing(dirname(folder))))

/** What is there only for a while, or is the agents' own. */
const passing = () =>
  Promise.all(
    [tmpdir(), '/tmp', ...['.claude', '.codex', '.agents'].map((name) => join(homedir(), name))].map(existing),
  )

/** The repo that a checkout belongs to: itself, unless it is a worktree. */
const mainOf = async (checkout: string) => {
  const shared = await sharedGitDir(await gitDirOf(checkout))
  return shared !== null && basename(shared) === '.git' ? dirname(shared) : checkout
}

/**
 * The project that a file is in, which may be gone or yet to be written. `own`: the chat's, which it is too when the path
 * leads nowhere. Null for a repo that is no project.
 */
export const projectOf = async (path: string, own: Project, projects: ReadonlyArray<Project>) => {
  const at = await existing(path)
  const top = await topOf(at)
  const repo = await mainOf(top).catch(() => null)
  if (repo !== null && repo === (await mainOf(await topOf(own.path)).catch(() => null))) return own
  const inMain = join(repo ?? top, relative(top, at))
  const [closest] = projects
    .filter((project) => isInside(project.path, inMain))
    .toSorted((a, b) => b.path.length - a.path.length)
  return closest ?? (repo === null ? own : null)
}

const isRepo = (folder: string) =>
  stat(join(folder, '.git')).then(
    () => true,
    () => false,
  )

/** Whether something was committed or written in a repo since then. */
const isWritten = Effect.fnUntraced(function* (repo: string, since: number) {
  const { code, stdout } = yield* tryGit(['log', '-1', '--format=%ct'], { cwd: repo })
  // Git counts in seconds.
  if (code === 0 && (Number(stdout.trim()) + 1) * 1000 > since) return true
  const status = yield* tryGit(['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all'], { cwd: repo })
  const paths = status.stdout.split('\0').flatMap((line) => (line === '' ? [] : [join(repo, line.slice(3))]))
  const times = yield* Effect.promise(() =>
    Promise.all(
      paths.map((path) =>
        stat(path).then(
          ({ mtimeMs }) => mtimeMs,
          () => 0,
        ),
      ),
    ),
  )
  return times.some((time) => time >= since)
})

export interface WorkPlace {
  /** The repo or worktree. */
  readonly folder: string
  /** The repo that it belongs to: the same, unless it is a worktree. */
  readonly repo: string
}

const since = (items: ReadonlyArray<Item>, after: ItemId | null) =>
  items.slice(items.findLastIndex(({ id }) => id === after) + 1)
/** Whether it is worth looking for: most turns end without. */
export const mayBeElsewhere = (items: ReadonlyArray<Item>, after: ItemId | null) =>
  stepsIn(since(items, after), '/').length >= LEAST

/** The other repo in which nearly all of the last work was done. Null when there is none. `after`: only what came since. */
export const findWork = Effect.fnUntraced(function* (items: ReadonlyArray<Item>, after: ItemId | null, cwd: string) {
  const steps = stepsIn(since(items, after), cwd)
  const { own, seen } = yield* Effect.promise(async () => {
    const [here, own, skipped] = [await existing(cwd), await existing(await topOf(cwd)), await passing()]
    // A chat that works in such a folder itself is used to it.
    const ignored = skipped.filter((folder) => !isInside(folder, here))
    const seen: Array<{ readonly at: number | undefined; readonly repos: ReadonlyArray<string> }> = []
    for (const { at, folders } of steps) {
      if (seen.length === LAST) break
      const real = await Promise.all(folders.map(existing))
      const repos = await Promise.all(real.map(topOf))
      const counted = repos.filter(
        (repo, index) =>
          !ignored.some((folder) => isInside(folder, real[index] ?? '')) && (repo === own || !isInside(own, repo)),
      )
      if (counted.length > 0) seen.push({ at, repos: counted })
    }
    return { own, seen }
  })
  const most = mostlyIn(seen, own)
  if (!most || !(yield* Effect.promise(() => isRepo(most.repo))) || !(yield* isWritten(most.repo, most.since)))
    return null
  return { folder: most.repo, repo: yield* Effect.promise(() => mainOf(most.repo)) } satisfies WorkPlace
})
