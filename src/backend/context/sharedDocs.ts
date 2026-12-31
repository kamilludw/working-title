import { createHash, randomUUID } from 'node:crypto'
import { appendFile, mkdir, readdir, readFile, readlink, realpath, rename, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { Effect, Semaphore } from 'effect'
import { sizeOf } from '../../shared/memoryIndex.ts'
import { Rejected } from '../../shared/rejected.ts'
import type { ProjectMemory, SharedDoc, SharedSkill } from '../../shared/rpc/context.ts'
import { readSkill } from '../skillFile.ts'

const INDEX = 'MEMORY.md'
/** Beside the notes: the names of those deleted here, so that Claude's own copies aren't offered again. */
export const DELETED = '.deleted'
export const agentsDir = () => join(homedir(), '.agents')
/** An empty one is like none: the app makes one itself when it starts. */
const versionOf = (text: string) => (text === '' ? null : createHash('sha256').update(text).digest('hex'))
export const missing = (error: NodeJS.ErrnoException) => {
  if (error.code === 'ENOENT') return null
  throw error
}
export const attempt = <A>(what: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (error) => (error instanceof Rejected ? error : new Rejected({ message: `Could not ${what}: ${error}` })),
  })

/** Where to write: behind a link. Null when nothing is there yet. */
const targetOf = async (path: string) => {
  const target = await realpath(path).catch(missing)
  const link = target === null ? await readlink(path).catch(() => null) : null
  if (link !== null)
    throw new Rejected({ message: `${basename(path)} is a link to ${link}, which isn’t there. Nothing was saved.` })
  return target
}
/** Whole or not at all: an agent may read it at any moment. A link stays a link. A new file gets `newMode`. */
export const replaceFile = async (path: string, text: string | Uint8Array, newMode?: number) => {
  await mkdir(dirname(path), { recursive: true })
  const target = (await targetOf(path)) ?? path
  const next = join(dirname(target), `.${basename(target)}.${randomUUID()}`)
  const mode = (await stat(target).catch(missing))?.mode ?? newMode
  await writeFile(next, text, mode === undefined ? {} : { mode })
  await rename(next, target)
}

const plainName = (name: string): Effect.Effect<string, Rejected> =>
  /^[\w][\w.\- ]*$/.test(name) ? Effect.succeed(name) : new Rejected({ message: `“${name}” can’t be a file name.` })

const noteName = (file: string) =>
  Effect.filterOrFail(
    plainName(file),
    (name) => name.endsWith('.md'),
    () => new Rejected({ message: 'Notes end in .md.' }),
  )

/** `memoryOf` gives the folder with the memory of a project. */
const pathOf = <R>(
  doc: SharedDoc,
  memoryOf: Effect.Effect<string, Rejected, R>,
): Effect.Effect<string, Rejected, R> => {
  switch (doc._tag) {
    case 'Instructions':
      return Effect.succeed(join(agentsDir(), 'AGENTS.md'))
    case 'Skill':
      return Effect.map(plainName(doc.name), (name) => join(agentsDir(), 'skills', name, 'SKILL.md'))
    case 'Memory':
      return Effect.flatMap(noteName(doc.file), (file) => Effect.map(memoryOf, (dir) => join(dir, file)))
  }
}

const changedMeanwhile = new Rejected({
  message: 'An agent or another app changed this meanwhile. Reload it first.',
})

/** Held while changing something in `~/.agents`. */
export const saving = Semaphore.makeUnsafe(1)

export const readDoc = Effect.fn('readDoc')(function* <R>(
  doc: SharedDoc,
  memoryOf: Effect.Effect<string, Rejected, R>,
) {
  const path = yield* pathOf(doc, memoryOf)
  const text = (yield* attempt('read it', () => readFile(path, 'utf8').catch(missing))) ?? ''
  return { text, version: versionOf(text) }
})

export const saveDoc = <R>(
  doc: SharedDoc,
  { text, version }: { readonly text: string; readonly version: string | null },
  memoryOf: Effect.Effect<string, Rejected, R>,
) =>
  Effect.gen(function* () {
    const path = yield* pathOf(doc, memoryOf)
    if ((yield* readDoc(doc, memoryOf)).version !== version) return yield* changedMeanwhile
    yield* attempt('save it', () => replaceFile(path, text))
    return { text, version: versionOf(text) }
  }).pipe(saving.withPermit)

/** The index without the list lines that lead to this note and nowhere else. All others keep every byte. */
const withoutNote = (index: string, file: string) =>
  (index.match(/[^\n]*\n|[^\n]+$/g) ?? [])
    .filter((line) => {
      const links = [...line.matchAll(/\]\((?:\.\/)?([^)]*)\)/g)].map(([, to]) => to)
      const isOnlyThis = links.length > 0 && links.every((to) => to === file || to === encodeURI(file))
      return !(isOnlyThis && /^\s*[-*+]\s/.test(line))
    })
    .join('')

/** Moves a note to the Trash, unless it changed since `changedAt`, and takes its line out of the index. */
export const deleteNote = <R>(
  file: string,
  changedAt: number,
  memoryOf: Effect.Effect<string, Rejected, R>,
  trash: (path: string) => Effect.Effect<void, Rejected>,
) =>
  Effect.gen(function* () {
    const dir = yield* memoryOf
    const path = join(dir, yield* noteName(file))
    // macOS finds the index by either name.
    if (file.toLowerCase() === INDEX.toLowerCase())
      return yield* new Rejected({ message: 'The index can’t be deleted.' })
    const now = yield* attempt('read it', () => stat(path).catch(missing))
    if (now?.mtimeMs !== changedAt) return yield* changedMeanwhile
    yield* trash(path)
    const index = join(dir, INDEX)
    yield* attempt('change the index', async () => {
      await appendFile(join(dir, DELETED), `${file}\n`)
      const before = await readFile(index, 'utf8').catch(missing)
      const after = before && withoutNote(before, file)
      if (after !== null && after !== before) await replaceFile(index, after)
    }).pipe(
      Effect.mapError(
        ({ message }) =>
          new Rejected({ message: `${file} is in the Trash, but its line in ${INDEX} is still there. ${message}` }),
      ),
    )
  }).pipe(saving.withPermit)

/** One line of a note's frontmatter. */
const field = (text: string, name: string) =>
  new RegExp(`^${name}:\\s*(.+)$`, 'm')
    .exec(/^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? '')?.[1]
    ?.replace(/^(["'])(.*)\1$/, '$2') ?? ''

/** The memory of a project, the newest note first. */
export const listMemory = (dir: string) =>
  attempt('read the memory', async (): Promise<ProjectMemory> => {
    const files = (await readdir(dir)).filter((file) => file.endsWith('.md') && file !== INDEX)
    const notes = await Promise.all(
      files.map(async (file) => {
        const path = join(dir, file)
        const [text, info] = await Promise.all([readFile(path, 'utf8').catch(missing), stat(path).catch(missing)])
        // An agent may just have deleted it.
        if (text === null || info === null) return []
        return [
          {
            file,
            name: field(text, 'name') || file.replace(/\.md$/, ''),
            description: field(text, 'description'),
            changedAt: info.mtimeMs,
          },
        ]
      }),
    )
    return {
      notes: notes.flat().sort((a, b) => b.changedAt - a.changedAt),
      index: sizeOf((await readFile(join(dir, INDEX), 'utf8').catch(missing)) ?? ''),
    }
  })

/** Seen with Codex. */
const LONGEST_NAME = 64
export const whyCodexLacks = async (folder: string) => {
  const { description, isLink, name } = await readSkill(folder)
  if (basename(folder).startsWith('.')) return 'IsHidden'
  if (!(await readdir(folder)).includes('SKILL.md')) return 'OtherCase'
  if (isLink) return 'IsLink'
  if (description === '') return 'NoDescription'
  return [...(name || basename(folder))].length > LONGEST_NAME ? 'NameTooLong' : null
}

export const listSharedSkills = attempt('read the skills', async () => {
  const dir = join(agentsDir(), 'skills')
  const names = (await readdir(dir).catch(missing)) ?? []
  const found = await Promise.all(
    names.map(async (name): Promise<ReadonlyArray<SharedSkill>> => {
      const folder = join(dir, name)
      if (!(await stat(join(folder, 'SKILL.md')).catch(() => null))) return []
      return [{ name, codexLacksIt: await whyCodexLacks(folder) }]
    }),
  )
  return found.flat().sort((a, b) => (a.name < b.name ? -1 : 1))
})
