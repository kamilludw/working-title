import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, realpath, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Effect, Schema, Semaphore } from 'effect'
import type { ProjectId } from '../../shared/domain.ts'
import { npmCiIn } from '../../shared/npmCi.ts'
import { Rejected } from '../../shared/rejected.ts'
import type { Exec, Output } from '../Exec.ts'
import { cloneFolders } from './clone.ts'

const MODULES = 'node_modules'
/** Where npm notes what it installed, also in the workspaces. It believes that as long as no folder is newer. */
const INSTALLED = `${MODULES}/.package-lock.json`
/** In the order in which npm looks for them. */
const LOCKS = ['npm-shrinkwrap.json', 'package-lock.json']

const Package = Schema.StructWithRest(
  Schema.Struct({
    resolved: Schema.optionalKey(Schema.String),
    link: Schema.optionalKey(Schema.Boolean),
    inBundle: Schema.optionalKey(Schema.Boolean),
    hasInstallScript: Schema.optionalKey(Schema.Boolean),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
)
type Packages = Readonly<Record<string, typeof Package.Type>>
const Installed = Schema.fromJsonString(
  Schema.StructWithRest(Schema.Struct({ packages: Schema.Record(Schema.String, Package) }), [
    Schema.Record(Schema.String, Schema.Unknown),
  ]),
)
/**
 * `key`: what they were installed with. `lock`: the hash of the lock file. `folders`: every `node_modules`, whose clone
 * has its number as its name.
 */
const Kept = Schema.fromJsonString(
  Schema.Struct({ key: Schema.String, lock: Schema.String, folders: Schema.Array(Schema.String) }),
)

/** Runs a command line of the user's in the worktree. */
type Shell = (line: string) => Effect.Effect<Output, Rejected, Exec>

// As a whole: what is stopped in the middle would go on beside whatever comes next.
const attempt = <A>(work: () => Promise<A>) =>
  Effect.uninterruptible(Effect.tryPromise({ try: work, catch: (error) => new Rejected({ message: String(error) }) }))
const remove = (path: string) => attempt(() => rm(path, { recursive: true, force: true }))
const read = <A>(schema: Schema.Decoder<A>, path: string) =>
  attempt(() => readFile(path, 'utf8')).pipe(Effect.flatMap(Schema.decodeUnknownEffect(schema)))

/** Every `node_modules` with something in it: that of the project, and those of its workspaces. */
const foldersOf = (packages: Packages) => [
  ...new Set(
    Object.keys(packages).flatMap((at) => {
      const end = `/${at}/`.indexOf(`/${MODULES}/`)
      return end < 0 ? [] : [`${at.slice(0, end)}${MODULES}`]
    }),
  ),
]
/** The package itself, or the one that brings it along. */
const bringerOf = (packages: Packages, at: string): string => {
  const by = at.slice(0, Math.max(at.lastIndexOf(`/${MODULES}/`), 0))
  return packages[at]?.inBundle && by.includes(MODULES) ? bringerOf(packages, by) : at
}
/**
 * The packages that aren't whole before their scripts have run. What those make can depend on the project. npm also
 * builds what it gets from git itself, and what comes with a `binding.gyp`.
 */
const unbuiltIn = (root: string, packages: Packages) => {
  const all = Object.entries(packages).filter(
    ([at, { hasInstallScript, link, resolved = 'https:' }]) =>
      at.includes(MODULES) &&
      !link &&
      (hasInstallScript || !/^https?:/.test(resolved) || existsSync(join(root, at, 'binding.gyp'))),
  )
  return [...new Set(all.map(([at]) => bringerOf(packages, at)))]
}

/** Whether each of these would be in `root` itself, not where a link leads. */
const areInside = (root: string, folders: ReadonlyArray<string>) =>
  attempt(async () => {
    for (const folder of folders)
      if ((await realpath(dirname(join(root, folder)))) !== dirname(join(root, folder))) return false
    return true
  })

/**
 * Keeps the npm packages of each project's newest setup in `home`, as they were published, so that the next worktree
 * starts with a clone of them.
 */
export const makePackages = (home: string) => {
  const turns = new Map<ProjectId, Semaphore.Semaphore>()
  const inTurn = (id: ProjectId) => {
    const turn = turns.get(id) ?? Semaphore.makeUnsafe(1)
    turns.set(id, turn)
    return turn.withPermit
  }
  const placesOf = (id: ProjectId) => {
    const own = join(home, id)
    const kept = join(own, 'kept')
    return { own, kept, about: join(kept, 'about.json'), next: join(own, 'next'), old: join(own, 'old') }
  }
  /** First what says that they are whole, as a quit can come in between. */
  const drop = (id: ProjectId) =>
    Effect.ignore(Effect.andThen(remove(placesOf(id).about), remove(placesOf(id).own)), { log: 'Warn' })
  const forget = (id: ProjectId) => drop(id).pipe(inTurn(id))

  /** What the worktree is to get, if npm works there and nothing is installed yet. */
  const lookAt = (cwd: string) =>
    Effect.gen(function* () {
      const root = yield* attempt(() => realpath(cwd))
      const file = LOCKS.map((name) => join(root, name)).find((path) => existsSync(path))
      if (file === undefined) return null
      const { packages } = yield* read(Installed, file)
      const folders = foldersOf(packages)
      if (Object.keys(packages).some((at) => at.startsWith('..')) || !(yield* areInside(root, folders))) return null
      if (!folders.includes(MODULES) || folders.some((folder) => existsSync(join(root, folder)))) return null
      // Nothing can be cloned to another disk.
      yield* attempt(() => mkdir(home, { recursive: true, mode: 0o700 }))
      if ((yield* attempt(() => stat(home))).dev !== (yield* attempt(() => stat(root))).dev) return null
      const text = yield* attempt(() => readFile(file))
      return { root, lock: createHash('sha256').update(text).digest('hex') }
    }).pipe(Effect.orElseSucceed(() => null))

  /** The kept packages, and where they go. Null when they don't fit, or something is there already. */
  const lookFor = (id: ProjectId, root: string, key: string) =>
    Effect.gen(function* () {
      const { about, kept } = placesOf(id)
      const known = yield* read(Kept, about)
      // The new branch may not have a workspace any more.
      const folders = known.folders.filter((folder) => existsSync(dirname(join(root, folder))))
      const isFree = known.key === key && !folders.some((folder) => existsSync(join(root, folder)))
      if (!isFree || !(yield* areInside(root, folders))) return null
      const clones = folders.map((folder) => ({
        from: join(kept, `${known.folders.indexOf(folder)}`),
        to: join(root, folder),
      }))
      return { lock: known.lock, clones }
    }).pipe(Effect.orElseSucceed(() => null))
  /** Which lock file the packages that are in the worktree now were kept for. Null when they couldn't be cloned. */
  const bring = (id: ProjectId, root: string, key: string) =>
    Effect.gen(function* () {
      // Another worktree may have replaced them meanwhile.
      const found = yield* lookFor(id, root, key)
      if (found === null || !(yield* cloneFolders(found.clones)).every(Boolean)) return null
      // Cloned folders are from now, so npm would take its note for out of date and read every package.
      yield* attempt(() => utimes(join(root, INSTALLED), new Date(), new Date()))
      return found.lock
    }).pipe(
      Effect.orElseSucceed(() => null),
      inTurn(id),
    )

  /**
   * Keeps what npm has installed, before any script can change it. Takes the packages that aren't whole
   * without one out of the worktree too, so that npm installs them again, with theirs.
   */
  const keep = Effect.fnUntraced(function* (root: string, id: ProjectId, key: string, lock: string) {
    const installed = yield* read(Installed, join(root, INSTALLED))
    const { packages } = installed
    const folders = foldersOf(packages)
    // In npm's linked layout, a package is in several places.
    if (Object.keys(packages).some((at) => at.includes(`${MODULES}/.`))) return false
    const left = unbuiltIn(root, packages)
    const isLeft = (at: string) => left.some((other) => at === other || at.startsWith(`${other}/`))
    const rest = Object.fromEntries(Object.entries(packages).filter(([at]) => !isLeft(at)))
    yield* attempt(async () => {
      for (const at of left) await rm(join(root, at), { recursive: true, force: true })
      await writeFile(join(root, INSTALLED), JSON.stringify({ ...installed, packages: rest }))
    })

    const { kept, next, old } = placesOf(id)
    yield* remove(next)
    yield* attempt(() => mkdir(next, { recursive: true, mode: 0o700 }))
    const clones = folders.map((folder, at) => ({ from: join(root, folder), to: join(next, `${at}`) }))
    if (!(yield* cloneFolders(clones)).every(Boolean)) return false
    yield* attempt(async () => {
      const known: typeof Kept.Type = { key, lock, folders }
      await writeFile(join(next, 'about.json'), JSON.stringify(known))
      await rm(old, { recursive: true, force: true })
      if (existsSync(kept)) await rename(kept, old)
      await rename(next, kept)
      // Takes seconds, and nobody has to wait for that. The next start of the app finishes it.
      void rm(old, { recursive: true, force: true }).catch(() => {})
    })
    return true
  })

  /** Whether npm has installed the packages of the lock file, those that are kept or as few new ones as it can. */
  const install = Effect.fnUntraced(function* (cwd: string, id: ProjectId, shell: Shell, options: string) {
    const place = yield* lookAt(cwd)
    if (place === null) return false
    const { lock, root } = place
    const node = yield* shell(`node -p 'process.versions.modules + process.arch'`)
    if (node.code !== 0) return false
    const key = `${node.stdout.trim()} ${options}`.trim()
    // `npm install` would choose other packages when the lock file doesn't fit, without a word.
    const check = `npm ci ${options} --dry-run --ignore-scripts --no-audit`
    if ((yield* lookFor(id, root, key)) !== null && (yield* shell(check)).code !== 0) return false

    const again = `npm install ${options} --no-save --package-lock`
    return yield* Effect.gen(function* () {
      const brought = yield* bring(id, root, key)
      if (brought !== lock) {
        const { code } = yield* shell(`${brought === null ? `npm ci ${options}` : again} --ignore-scripts --no-audit`)
        if (code !== 0) return false
        const isKept = yield* keep(root, id, key, lock).pipe(
          inTurn(id),
          Effect.catch((error) => Effect.as(Effect.logWarning('packages not kept', error), false)),
        )
        if (!isKept) return false
      }
      return (yield* shell(again)).code === 0
    }).pipe(
      // Something may be wrong with those that are kept.
      Effect.tap((isInstalled) => (isInstalled ? Effect.void : forget(id))),
      Effect.tapError(() => forget(id)),
    )
  })

  return {
    /**
     * Runs a project's setup command in a new worktree. A plain `npm ci` in it starts with the packages of the last one.
     * When anything about that is in doubt, the command runs as it was written.
     */
    setUp: Effect.fnUntraced(function* (command: string, cwd: string, id: ProjectId, shell: Shell) {
      const npm = npmCiIn(command)
      if (!npm) return yield* shell(command)
      if (!(yield* install(cwd, id, shell, npm.options))) return yield* shell(command)
      return npm.rest === null ? { code: 0, stdout: '', stderr: '' } : yield* shell(npm.rest)
    }),
    forget,
    /** Also what a quit left half done. */
    keepOnly: Effect.fnUntraced(function* (ids: ReadonlyArray<ProjectId>) {
      const names = yield* attempt(() => readdir(home)).pipe(Effect.orElseSucceed(() => []))
      for (const name of names) {
        const id = name as ProjectId
        const { next, old } = placesOf(id)
        if (!ids.includes(id)) yield* forget(id)
        else yield* Effect.ignore(Effect.andThen(remove(next), remove(old))).pipe(inTurn(id))
      }
    }),
  }
}
