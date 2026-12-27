import { access, constants, readFile } from 'node:fs/promises'
import { dirname, join, posix, resolve } from 'node:path'
import { Effect, Option, Schema } from 'effect'
import { isSameCommand, type ProjectCommand } from '../../shared/rpc/terminal.ts'
import { tryGit } from '../git/git.ts'
import { topOf } from '../worktrees/head.ts'

const Manifest = Schema.fromJsonString(
  Schema.Struct({
    scripts: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    packageManager: Schema.optionalKey(Schema.String),
  }),
)

/** Null when there is no such file. */
const read = (...names: ReadonlyArray<string>) =>
  Effect.promise(async () => {
    for (const name of names) {
      const text = await readFile(name, 'utf8').catch(() => null)
      if (text !== null) return text
    }
    return null
  })
const readManifest = (folder: string) =>
  read(join(folder, 'package.json')).pipe(
    Effect.map((text) => (text === null ? undefined : Option.getOrUndefined(Schema.decodeOption(Manifest)(text)))),
  )

/** The targets a user would type: no paths, patterns or special ones. */
export const makeTargets = (makefile: string) => {
  const rules = makefile.matchAll(/^([A-Za-z0-9_][\w. -]*?)\s*:(?!:{0,2}=)/gm)
  return [...new Set([...rules].flatMap(([, names = '']) => names.split(/\s+/)))].filter(
    (name) => !name.startsWith('-'),
  )
}

/** The recipes `just --list` would show. */
export const justRecipes = (justfile: string) =>
  [...justfile.matchAll(/((?:^\[.*\]\s*\n)*)^@?([A-Za-z][\w-]*)(?:[ \t][^:\n]*)?:(?!=)/gm)].flatMap(
    ([, attributes = '', name = '']) => (/\bprivate\b/.test(attributes) ? [] : [name]),
  )

const scriptsIn = (root: string, folder: string) =>
  Effect.map(
    readManifest(join(root, folder)),
    (manifest): ReadonlyArray<ProjectCommand> =>
      Object.keys(manifest?.scripts ?? {})
        // It would be taken for an option.
        .filter((name) => !name.startsWith('-'))
        .map((name) => ({ kind: 'script', name, folder })),
  )

/** What can be run in the folder itself. */
export const rootCommands = Effect.fnUntraced(function* (root: string) {
  const scripts = yield* scriptsIn(root, '')
  // The order in which make and just look for them.
  const makefile = yield* read(...['GNUmakefile', 'makefile', 'Makefile'].map((name) => join(root, name)))
  const justfile = yield* read(...['justfile', '.justfile', 'Justfile'].map((name) => join(root, name)))
  return [
    ...scripts,
    ...makeTargets(makefile ?? '').map((name): ProjectCommand => ({ kind: 'make', name, folder: '' })),
    ...justRecipes(justfile ?? '').map((name): ProjectCommand => ({ kind: 'just', name, folder: '' })),
  ]
})

/** The scripts of all other packages that git doesn't ignore. */
export const packageCommands = Effect.fnUntraced(function* (root: string) {
  const files = yield* tryGit(
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ':(glob)*/**/package.json'],
    { cwd: root },
  )
  const folders = files.code === 0 ? [...new Set(files.stdout.split('\0').filter(Boolean).map(posix.dirname))] : []
  const scripts = yield* Effect.forEach(folders.sort(), (folder) => scriptsIn(root, folder), { concurrency: 16 })
  return scripts.flat()
})

const LOCKFILES = {
  'pnpm-lock.yaml': 'pnpm',
  'yarn.lock': 'yarn',
  'bun.lock': 'bun',
  'bun.lockb': 'bun',
  'package-lock.json': 'npm',
}

/** Of the nearest lockfile, from the package up to the top of the repo, or else the nearest one that a package names. */
const packageManager = Effect.fnUntraced(function* (root: string, folder: string) {
  const top = yield* Effect.promise(() => topOf(root))
  let wanted: string | undefined
  for (let at = join(root, folder); ; at = dirname(at)) {
    for (const [file, manager] of Object.entries(LOCKFILES)) {
      const exists = yield* Effect.promise(() =>
        access(join(at, file)).then(
          () => true,
          () => false,
        ),
      )
      if (exists) return manager
    }
    wanted ??= (yield* readManifest(at))?.packageManager?.split('@')[0]
    if (at === top) break
  }
  return Object.values(LOCKFILES).find((manager) => manager === wanted) ?? 'npm'
})

/** Whether the project really has it: commands come from the page. */
export const hasCommand = (root: string, command: ProjectCommand) =>
  Effect.map(command.folder === '' ? rootCommands(root) : packageCommands(root), (known) =>
    known.some((other) => isSameCommand(other, command)),
  )

/** What to start for a command, and where. */
export const commandLine = Effect.fnUntraced(function* (root: string, { folder, kind, name }: ProjectCommand) {
  if (kind !== 'script') return { file: kind, args: [name], cwd: root }
  return { file: yield* packageManager(root, folder), args: ['run', name], cwd: join(root, folder) }
})

/** Whether `file` can be run: a name that is on the `path`, or an absolute one. */
export const isInstalled = (file: string, path: string) =>
  Effect.promise(() =>
    Promise.any(path.split(':').map((folder) => access(resolve(folder, file), constants.X_OK))).then(
      () => true,
      () => false,
    ),
  )
