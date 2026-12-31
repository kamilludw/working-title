import { randomUUID } from 'node:crypto'
import {
  access,
  appendFile,
  constants,
  link as linkFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { Effect } from 'effect'
import { Rejected } from '../../shared/rejected.ts'
import type { ClaudesMemory } from '../../shared/rpc/context.ts'
import { findMemory, memories, memoryDirOf, pendingLink, repoRoot } from '../SharedContext.ts'
import { notThere } from '../worktrees/head.ts'
import { attempt, missing, namesIn, replaceFile, saving, targetOf } from './sharedDocs.ts'

const INDEX = 'MEMORY.md'

/**
 * Where Claude keeps its own memory of a repo when it runs outside this app, given the real path. `configDir`: what the
 * user's shell sets. Seen with 2.1.358; it shortens paths of over 200 characters, for which there is no folder here.
 */
export const claudeMemoryDir = (root: string, configDir = join(homedir(), '.claude')) =>
  join(configDir, 'projects', root.normalize('NFC').replace(/[^a-zA-Z0-9]/g, '-'), 'memory')

const readIndex = async (dir: string) => (await readFile(join(dir, INDEX), 'utf8').catch(missing)) ?? ''

/** Adds the lines of another index that link to these notes, except to those that have one here. */
const addLines = async (dir: string, index: string, names: ReadonlyArray<string>) => {
  const before = (await readIndex(dir)).trimEnd()
  const links = names.map((name) => `](${name})`).filter((link) => !before.includes(link))
  const lines = index.split('\n').filter((line) => links.some((link) => line.includes(link)))
  if (lines.length === 0) return
  await replaceFile(join(dir, INDEX), `${[...(before === '' ? [] : [before]), ...lines].join('\n')}\n`)
}

/** By their paths. Not what an older file was kept as, nor what is hidden, such as a file that is being written. */
const filesIn = async (dir: string) =>
  ((await readdir(dir, { withFileTypes: true, recursive: true }).catch(missing)) ?? [])
    .filter((entry) => !entry.isDirectory() && !entry.name.endsWith('.old'))
    .map(({ name, parentPath }) => relative(dir, join(parentPath, name)))
    .filter((path) => !/(^|\/)\./.test(path))

/** Null when there is none, and for a blank one unless that counts too. */
const readDated = async (path: string, blankCounts = false) => {
  const info = await stat(path).catch(missing)
  if (!info?.isFile()) return null
  const text = await readFile(path).catch(missing)
  if (text === null || (!blankCounts && text.toString().trim() === '')) return null
  return { text, at: info.mtime, mode: info.mode }
}

/** `link` as it leads to the same from the other folder. What lies within the old folder comes along itself. */
const linkFrom = async (link: string, from: string, to: string, old: string) => {
  const was = resolve(await realpath(dirname(from)), link)
  return was === resolve(dirname(to), link) || was.startsWith(`${await realpath(old)}${sep}`) ? link : was
}

/** A name that nothing has, for what is kept. */
const freeName = async (path: string, at: Date) => {
  for (let time = at.getTime(); ; time++) {
    const name = `${path}.${time}.old`
    if ((await lstat(name).catch(missing)) === null) return name
  }
}

/**
 * Copies a file of the folder `old` unless the one that is there is newer. An older one is kept under a name that isn't
 * a note's.
 */
const bringNewer = async (from: string, to: string, old: string) => {
  const there = await lstat(to).catch(missing)
  const isNew = there === null
  const link = isNew ? await readlink(from).catch(() => null) : null
  if (link !== null) {
    await mkdir(dirname(to), { recursive: true })
    return await symlink(await linkFrom(link, from, to, old), to)
  }
  // Has no room for a file, which stays in the old folder.
  const info = await stat(to).catch(missing)
  if (info?.isDirectory() || (!isNew && info === null)) return
  // An empty file that isn't a note may say something by being there.
  const [theirs, ours] = await Promise.all([readDated(from, isNew && !from.endsWith('.md')), readDated(to)])
  if (theirs === null || ours?.text.equals(theirs.text) || (ours && ours.at >= theirs.at)) return
  await mkdir(dirname(to), { recursive: true })
  const next = join(dirname(to), `.${basename(to)}.${randomUUID()}`)
  try {
    await writeFile(next, theirs.text, { mode: theirs.mode })
    // Or else a copy would seem newer than a note that was changed since.
    await utimes(next, theirs.at, theirs.at)
    // Moved, not copied, and nothing is replaced: what an agent writes there at this moment is kept too.
    const kept = there && (await freeName(to, ours?.at ?? there.mtime))
    if (kept) await rename(to, kept)
    await linkFile(next, to).catch(async (error) => {
      if (error.code === 'EEXIST') return
      if (kept) await rename(kept, to)
      throw error
    })
  } finally {
    await rm(next, { force: true })
  }
}

/** A file where this one has a folder, or a link that leads nowhere: it stays in the old folder. */
const unlessInTheWay = (error: NodeJS.ErrnoException | Rejected) => {
  if (error instanceof Rejected || ['ENOTDIR', 'EEXIST', 'ENOENT', 'ELOOP'].includes(error.code ?? '')) return
  throw error
}

/** Joins two memories of one project: it may have been at `to` before. */
const joinMemory = async (from: string, to: string) => {
  const indexes = await Promise.all([from, to].map(readIndex))
  for (const name of await filesIn(from)) await bringNewer(join(from, name), join(to, name), from).catch(unlessInTheWay)
  // Both may have notes that the newer index doesn't know.
  for (const index of indexes) await addLines(to, index, await filesIn(to)).catch(unlessInTheWay)
}

/** The last of our own names that the memory of a repo goes by: a project that moved has links to more than one. */
const lastName = async (root: string) => {
  const all = await realpath(memories())
  let last = join(all, basename(memoryDirOf(root)))
  for (let next: string | null = last; next !== null && dirname(next) === all; ) {
    last = next
    const to: string | null = await readlink(last).catch(() => null)
    next = to && resolve(all, to)
  }
  return last
}

/** Whether another repo than `root` is at the old place. The same one when only its capitals changed. */
const isStillThere = async (before: string, root: string) => {
  const still = await realpath(before).catch(notThere)
  return still !== null && still !== (await realpath(root))
}

/**
 * Makes the memory of the repo `before` lead to `to`, that of `root`, for all that still knows the old place: a worktree that git has not repaired, or an agent
 * that was started before. The old folder stays under another name. Not when the old repo is still there: it only lost
 * a project to another one, and keeps its own memory.
 */
const leadTo = (before: string, root: string, to: string, bring = joinMemory) =>
  attempt('bring the notes along', async () => {
    const named = memoryDirOf(before)
    const real = await realpath(named).catch(missing)
    const target = await realpath(to)
    // Another project in the same repo moved already.
    if (real === target) return
    // A link from an earlier move leads to the folder that the others know. One of the user's own leads elsewhere.
    const isOurs = real !== null && dirname(real) === (await realpath(dirname(named)))
    const from = isOurs ? real : await lastName(before)
    await bring(from, target)
    if (await isStillThere(before, root)) return
    const kept = await freeName(from, new Date())
    // Ready before the folder goes: should the app end in between, `findMemory` puts it in place.
    const next = pendingLink(from)
    await rm(next, { force: true })
    await symlink(to, next)
    try {
      const isThere = (await rename(from, kept).catch(missing)) !== null
      await rename(next, from).catch(async (error) => {
        // `findMemory` ran in between and put it there.
        if ((await realpath(from).catch(missing)) === target) return
        if (isThere) await rename(kept, from)
        throw error
      })
    } finally {
      await rm(next, { force: true })
    }
    // Again, for a note that was written meanwhile.
    await bring(kept, target)
  }).pipe(saving.withPermit)

/** Where `root` was before `from` became `to`: what both end with didn't change. A submodule's root isn't above it. */
const rootBefore = (root: string, from: string, to: string) => {
  const [before, after] = [from.split(sep), to.split(sep)]
  while (before.length > 0 && before.at(-1) === after.at(-1)) {
    before.pop()
    after.pop()
  }
  const now = after.join(sep)
  return `${root}${sep}`.startsWith(`${now}${sep}`) ? `${before.join(sep)}${root.slice(now.length)}` : root
}

/** The notes that a text links to, however it writes their names. */
const linkedIn = (text: string) =>
  [...text.matchAll(/\]\((?![a-z]+:)(?:\.\/)?([^)]*\.md)\)/gi)].map(([, to = '']) => {
    try {
      return decodeURI(to).toLowerCase()
    } catch {
      return to.toLowerCase()
    }
  })

/** Whether a line says only which notes there are, all of them known. */
const isKnown = (line: string, known: ReadonlySet<string>) => {
  const links = linkedIn(line)
  return links.length > 0 && links.every((name) => known.has(name))
}

/** The lines of an index by the heading they stand below. Those before the first one get a heading too. */
const sectionsOf = (index: string) =>
  index.split(/^(?=#)/m).map((part) => {
    const [first = '', ...rest] = part.split('\n')
    return part.startsWith('#') ? { title: first.trim(), lines: rest } : { title: '# Memory', lines: [first, ...rest] }
  })

/**
 * What an index says that another one doesn't. Anything other than a note counts, and comes along, with its heading:
 * below another one than “Never”, a rule could say the opposite.
 */
const newIn = (index: string, other: string) => {
  const keyOf = (title: string, line: string) => `${title}\n${line.trim()}`
  const [known, theirs] = [new Set(linkedIn(other)), sectionsOf(other)]
  const said = new Set(theirs.flatMap(({ lines, title }) => lines.map((line) => keyOf(title, line))))
  let last = theirs.at(-1)?.title
  return sectionsOf(index).flatMap(({ lines, title }) => {
    const fresh = lines.filter((line) => line.trim() !== '' && !said.has(keyOf(title, line)) && !isKnown(line, known))
    if (title === last || fresh.every((line) => linkedIn(line).length > 0)) return fresh
    last = title
    return [title, ...fresh]
  })
}

/** Adds to Claude's index and leaves all that is in it as it is, also what Claude writes at this moment. */
const addIndex = async (index: string, to: string) => {
  const path = join(to, INDEX)
  // Throws for a link that leads nowhere.
  await targetOf(path)
  const before = await readIndex(to)
  const added = before.trim() === '' ? [index.trim()] : newIn(index, before)
  if (added.join('') === '') return
  await appendFile(path, `${before === '' || before.endsWith('\n') ? '' : '\n'}${added.join('\n')}\n`)
}

/** Joins the memory at `from` into Claude's own, whose index stays the first. */
const joinClaudes = async (from: string, to: string) => {
  // Some disks tell capitals apart, and Claude's links have its own.
  const theirs = new Map((await filesIn(to)).map((name) => [name.toLowerCase(), name]))
  for (const name of await filesIn(from)) {
    if (name.toLowerCase() === INDEX.toLowerCase()) continue
    await bringNewer(join(from, name), join(to, theirs.get(name.toLowerCase()) ?? name), from).catch(unlessInTheWay)
  }
  // Last, so that it names no note that isn't there.
  await addIndex(await readIndex(from), to)
}

/** Once the old folder is a link to Claude's, a link from there into it would lead in a circle. */
const refuseCircle = async (from: string, to: string) => {
  const isIn = (path: string, folder: string) => `${path}${sep}`.startsWith(`${folder}${sep}`)
  if (isIn(from, to) || isIn(to, from))
    throw new Rejected({ message: `One of these folders is in the other: ${from}, ${to}` })
  for (const entry of await readdir(to, { withFileTypes: true, recursive: true })) {
    if (!entry.isSymbolicLink()) continue
    const path = join(entry.parentPath, entry.name)
    const target = await realpath(path).catch(() => null)
    if (target !== null && isIn(target, from))
      throw new Rejected({ message: `${path} is a link to ${target}. Replace it with a copy, then try again.` })
  }
}

/** Fails when Claude's folder can't take the place of the one at `ours`. */
const requireFit = async (ours: string, claudes: string) => {
  await access(claudes, constants.W_OK | constants.X_OK)
  await refuseCircle(ours, claudes)
}

/** The newest folder that was replaced by the link to Claude's, unless it was empty. */
const folderBefore = async (root: string) => {
  const last = await lastName(root)
  const all = dirname(last)
  const [newest] = (await readdir(all))
    .filter((name) => name.startsWith(`${basename(last)}.`) && /^\d+\.old$/.test(name.slice(basename(last).length + 1)))
    .sort()
    .toReversed()
  if (newest === undefined || (await filesIn(join(all, newest))).length === 0) return null
  return `~/.agents/memory/${newest}`
}

const foldersOf = Effect.fnUntraced(
  function* (cwd: string, configDir: string | undefined) {
    const [root, ours] = yield* Effect.all([repoRoot(cwd), findMemory(cwd)])
    const claudes = yield* attempt("read Claude's memory", async () =>
      realpath(claudeMemoryDir(await realpath(root), configDir)).catch(missing),
    )
    return { root, ours, claudes }
  },
  Effect.mapError(({ message }) => new Rejected({ message })),
)

/** What Claude has of its own about the project in `cwd`, and whether that is the project's memory here. */
export const findClaudes = Effect.fnUntraced(function* (cwd: string, configDir: string | undefined) {
  const { claudes, ours, root } = yield* foldersOf(cwd, configDir)
  if (claudes === null) return null
  return yield* attempt("read Claude's memory", async (): Promise<ClaudesMemory | null> => {
    if (claudes === ours) return { _tag: 'Used', before: await folderBefore(root).catch(() => null) }
    const notes = await namesIn(claudes)
    return notes.length === 0 ? null : { _tag: 'Apart', notes: notes.length }
  })
})

/** Makes Claude's own folder the memory of the project in `cwd`. The one used until now stays under another name. */
export const useClaudes = Effect.fnUntraced(function* (cwd: string, configDir: string | undefined) {
  const { claudes, ours, root } = yield* foldersOf(cwd, configDir)
  if (claudes === null) return yield* new Rejected({ message: 'Claude has no notes of its own here any more.' })
  if (claudes === ours) return
  yield* attempt("use Claude's memory", () => requireFit(ours, claudes))
  yield* leadTo(root, root, claudes, joinClaudes)
})

/** Where the memory of a repo that moved lies when that isn't here, and the name it goes by. Null when it can't stay there. */
const findElsewhere = async (before: string, root: string) => {
  const folder = await realpath(memoryDirOf(before)).catch(missing)
  if (folder === null || dirname(folder) === (await realpath(memories())) || (await isStillThere(before, root)))
    return null
  return { folder, name: await lastName(before) }
}

/**
 * The memory is kept by the path of the repo, so that of a project that is somewhere else now moves too. In Claude's own
 * folder it stays: an agent that was started before was given that one, so no link of ours would lead its notes here.
 */
export const moveMemory = Effect.fnUntraced(
  function* (from: string, to: string) {
    const root = yield* repoRoot(to)
    const before = rootBefore(root, from, to)
    const move = Effect.flatMap(findMemory(to), (dir) => leadTo(before, root, dir))
    const elsewhere = yield* attempt('find the notes', () => findElsewhere(before, root))
    if (elsewhere === null) return yield* move
    const { folder, name } = elsewhere
    const named = memoryDirOf(root)
    yield* attempt('keep the notes there', async () =>
      requireFit((await realpath(named).catch(missing)) ?? named, folder),
    ).pipe(
      Effect.andThen(leadTo(root, root, name, joinClaudes)),
      Effect.catch(() => move),
    )
  },
  Effect.mapError(({ message }) => new Rejected({ message })),
)
