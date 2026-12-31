import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, realpath, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Effect, Schema, Semaphore } from 'effect'
import type { ProjectId } from '../../shared/domain.ts'
import { npmCiIn } from '../../shared/npmCi.ts'
import { Rejected } from '../../shared/rejected.ts'
import { Exec, type Output } from '../Exec.ts'
import { cloneFolders } from './clone.ts'

const MODULES = 'node_modules'
/** Where npm notes what it installed, also in the workspaces. It believes that as long as no folder is newer. */
const INSTALLED = `${MODULES}/.package-lock.json`
const LOCKS = ['package-lock.json', 'npm-shrinkwrap.json']
const FIND_TIMEOUT = 5 * 60_000

const Package = Schema.StructWithRest(
  Schema.Struct({
    version: Schema.optionalKey(Schema.String),
    resolved: Schema.optionalKey(Schema.String),
    integrity: Schema.optionalKey(Schema.String),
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
/** `key`: what they were installed with. `folders`: every `node_modules`, whose clone has its number as its name. */
const Kept = Schema.fromJsonString(
  Schema.Struct({ key: Schema.String, content: Schema.String, folders: Schema.Array(Schema.String) }),
)

/** Runs a command line of the user's in the worktree. */
type Shell = (line: string) => Effect.Effect<Output, Rejected, Exec>

// As a whole: what is stopped in the middle would go on beside whatever comes next.
const attempt = <A>(work: () => Promise<A>) =>
  Effect.uninterruptible(Effect.tryPromise({ try: work, catch: (error) => new Rejected({ message: String(error) }) }))
const remove = (path: string) => attempt(() => rm(path, { recursive: true, force: true }))
const read = <A>(schema: Schema.Decoder<A>, path: string) =>
  attempt(() => readFile(path, 'utf8')).pipe(Effect.flatMap(Schema.decodeUnknownEffect(schema)))

const contentOf = (packages: Packages) => {
  const all = Object.entries(packages).map(([at, { integrity, resolved, version }]) => [
    at,
    version,
    resolved,
    integrity,
  ])
  return createHash('sha256').update(JSON.stringify(all.sort())).digest('hex')
}
/** Every `node_modules` with something in it: that of the project, and those of its workspaces. */
const foldersOf = (packages: Packages) => [
  ...new Set(
    Object.keys(packages).flatMap((at) => {
      const end = `/${at}/`.indexOf(`/${MODULES}/`)
      return end < 0 ? [] : [`${at.slice(0, end)}${MODULES}`]
    }),
  ),
]
/** The package that a file belongs to, or the one that brings it along. Null for what npm didn't install. */
const ownerOf = (packages: Packages, file: string): string | null => {
  for (let at = file; at.includes(MODULES); at = dirname(at)) {
    const found = packages[at]
    if (!found || found.link) continue
    return found.inBundle ? (ownerOf(packages, dirname(at)) ?? at) : at
  }
  return null
}

/** Whether npm works in this folder, and only npm decides what is in its packages. */
const isPlain = (cwd: string) =>
  attempt(async () => {
    const about = await readFile(join(cwd, 'package.json'), 'utf8')
    return LOCKS.some((name) => existsSync(join(cwd, name))) && !about.includes('patch-package')
  }).pipe(Effect.orElseSucceed(() => false))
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

  /** Whether the kept packages are in the worktree now, and npm made them those of its lock file. */
  const bring = Effect.fnUntraced(function* (
    { cwd, id, shell }: { readonly cwd: string; readonly id: ProjectId; readonly shell: Shell },
    key: string,
    options: string,
  ) {
    const { about, kept } = placesOf(id)
    const root = yield* attempt(() => realpath(cwd))
    /** Null when they don't fit, or something is there already. */
    const look = Effect.gen(function* () {
      const known = yield* read(Kept, about)
      // The new branch may not have a workspace any more.
      const folders = known.folders.filter((folder) => existsSync(dirname(join(root, folder))))
      const isFree = known.key === key && !folders.some((folder) => existsSync(join(root, folder)))
      if (!isFree || !(yield* areInside(root, folders))) return null
      return folders.map((folder) => ({ from: join(kept, `${known.folders.indexOf(folder)}`), to: join(root, folder) }))
    }).pipe(Effect.orElseSucceed(() => null))
    if ((yield* look) === null) return false
    // `npm install` would choose other packages when the lock file doesn't fit, without a word.
    const check = yield* shell(`npm ci ${options} --dry-run --ignore-scripts --no-audit`)
    if (check.code !== 0) return false

    const isCloned = yield* Effect.gen(function* () {
      // Another worktree may have replaced them meanwhile.
      const folders = yield* look
      if (folders === null || !(yield* cloneFolders(folders)).every(Boolean)) return false
      // Cloned folders are from now, so npm would take its note for out of date and read every package.
      yield* attempt(() => utimes(join(root, INSTALLED), new Date(), new Date()))
      return true
    }).pipe(
      Effect.orElseSucceed(() => false),
      inTurn(id),
    )
    const install = shell(`npm install ${options} --no-save --package-lock`).pipe(Effect.tapError(() => forget(id)))
    if (isCloned && (yield* install).code === 0) return true
    yield* forget(id)
    return false
  })

  /** Takes over what a setup has installed. */
  const keep = Effect.fnUntraced(function* (cwd: string, id: ProjectId, key: string) {
    const root = yield* attempt(() => realpath(cwd))
    if (!existsSync(join(root, INSTALLED))) return
    const installed = yield* read(Installed, join(root, INSTALLED))
    const { packages } = installed
    const folders = foldersOf(packages)
    // Outside the worktree, or in npm's linked layout, where a package is in several places.
    if (Object.keys(packages).some((at) => at.startsWith('..') || at.includes(`${MODULES}/.`))) return
    if (!folders.includes(MODULES) || !(yield* areInside(root, folders))) return
    const content = contentOf(packages)
    const { about, kept, next, old } = placesOf(id)
    const known = yield* read(Kept, about).pipe(Effect.orElseSucceed(() => null))
    if (known?.key === key && known.content === content) return

    yield* remove(next)
    yield* attempt(() => mkdir(next, { recursive: true, mode: 0o700 }))
    const cloned = yield* cloneFolders(
      folders.map((folder, at) => ({ from: join(root, folder), to: join(next, `${at}`) })),
    )
    // On another disk, or without room.
    if (!cloned.every(Boolean)) return yield* drop(id)
    // After the clone, so that it finds more than is in there rather than less. Not by the date of a file, as `cp -p` keeps that.
    const { run } = yield* Exec
    const { code, stdout } = yield* run('find', [...folders, '-newercm', INSTALLED, '-print0'], {
      cwd: root,
      timeout: FIND_TIMEOUT,
    })
    const changed = stdout.split('\0')
    // Whose commands those are, nothing says.
    if (code !== 0 || changed.some((file) => folders.some((folder) => `${file}/`.startsWith(`${folder}/.bin/`))))
      return yield* drop(id)
    // An install script can depend on the project, so it has to run again.
    const scripted = Object.keys(packages).filter((at) => packages[at]?.hasInstallScript)
    const left = [...new Set([...changed, ...scripted].flatMap((file) => ownerOf(packages, file) ?? []))]
    yield* attempt(async () => {
      for (const [at, folder] of folders.entries()) {
        const clone = join(next, `${at}`)
        // What tools keep beside the packages.
        for (const name of await readdir(clone))
          if (name.startsWith('.') && name !== '.bin' && name !== '.package-lock.json')
            await rm(join(clone, name), { recursive: true, force: true })
        for (const other of left)
          if (other.startsWith(`${folder}/`))
            await rm(join(clone, other.slice(folder.length)), { recursive: true, force: true })
      }
      const isLeft = (at: string) => left.some((other) => at === other || at.startsWith(`${other}/`))
      const rest = Object.fromEntries(Object.entries(packages).filter(([at]) => !isLeft(at)))
      const note = JSON.stringify({ ...installed, packages: rest })
      await writeFile(join(next, `${folders.indexOf(MODULES)}`, '.package-lock.json'), note)
      const known: typeof Kept.Type = { key, content, folders }
      await writeFile(join(next, 'about.json'), JSON.stringify(known))
      await rm(old, { recursive: true, force: true })
      if (existsSync(kept)) await rename(kept, old)
      await rename(next, kept)
      // Takes seconds, and nobody has to wait for that. The next start of the app finishes it.
      void rm(old, { recursive: true, force: true }).catch(() => {})
    }).pipe(Effect.onError(() => Effect.ignore(remove(next))))
  })

  return {
    /**
     * Runs a project's setup command in a new worktree. A plain `npm ci` in it starts with the packages of the last one.
     * When anything about that is in doubt, the command runs as it was written.
     */
    setUp: Effect.fnUntraced(function* (command: string, cwd: string, id: ProjectId, shell: Shell) {
      const npm = npmCiIn(command)
      if (!npm || !(yield* isPlain(cwd))) return yield* shell(command)
      const node = yield* shell(`node -p 'process.versions.modules + process.arch'`)
      if (node.code !== 0) return yield* shell(command)
      const key = `${node.stdout.trim()} ${npm.options}`.trim()
      const isThere = yield* bring({ cwd, id, shell }, key, npm.options)
      const output = isThere ? (npm.rest === null ? node : yield* shell(npm.rest)) : yield* shell(command)
      if (output.code === 0)
        yield* keep(cwd, id, key).pipe(
          inTurn(id),
          Effect.catch((error) => Effect.logWarning('packages not kept', error)),
        )
      return output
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
