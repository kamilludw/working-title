import { type FSWatcher, watch } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { Context, Effect, Layer, PubSub, RcMap, Stream } from 'effect'

/** How long it must be quiet before subscribers hear about it, and how long they wait at most, in milliseconds. */
const QUIET = 150
const LONGEST = 1_000

/** Files that change often and mean nothing to the user: packages, and what git writes besides its state. */
export const isNoise = (path: string) => {
  const parts = path.split(sep)
  if (parts.includes('node_modules') || parts.at(-1) === '.DS_Store') return true
  const git = parts.indexOf('.git')
  // Worktrees keep their state in the main repo's folder; each is somebody else's.
  return git >= 0 && (['objects', 'worktrees'].includes(parts[git + 1] ?? '') || path.endsWith('.lock'))
}

/** Where the folder's checkout keeps its state when that is outside the folder, as with a worktree. */
const outerGitDir = async (folder: string) => {
  for (let at = folder; ; at = dirname(at)) {
    const git = join(at, '.git')
    const found = await readFile(git, 'utf8').then(
      (link) => /^gitdir: (.+)$/m.exec(link)?.[1] ?? null,
      (error) => (error.code === 'EISDIR' ? git : null),
    )
    if (found !== null) return at === folder && found === git ? null : resolve(at, found)
    if (at === dirname(at)) return null
  }
}

/** The folder that the state at `gitDir` shares with other worktrees, null when it shares nothing. */
const sharedGitDir = (gitDir: string) =>
  readFile(join(gitDir, 'commondir'), 'utf8').then(
    (path) => resolve(gitDir, path.trim()),
    () => null,
  )

/** Tells when something in a folder changed: its files, or its commit, branch or staged files. */
export class Watch extends Context.Service<
  Watch,
  {
    /** Emits at once, and then after every burst of changes. A slow reader gets one for all it missed. */
    readonly changes: (folder: string) => Stream.Stream<void>
  }
>()('hearthside/backend/Watch') {
  static readonly layer = Layer.effect(
    Watch,
    Effect.gen(function* () {
      const folders = yield* RcMap.make({
        lookup: Effect.fnUntraced(function* (folder: string) {
          const changed = yield* PubSub.sliding<void>(1)
          const outer = yield* Effect.promise(() => outerGitDir(folder))
          const shared = outer && (yield* Effect.promise(() => sharedGitDir(outer)))
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              let timer: NodeJS.Timeout | undefined
              let since: number | null = null
              const tell = () => {
                since = null
                // The unsafe one would tell nobody while a slow subscriber has yet to hear the last one.
                Effect.runSync(PubSub.publish(changed, undefined))
              }
              const onChange = () => {
                const now = Date.now()
                since ??= now
                clearTimeout(timer)
                timer = setTimeout(tell, Math.max(0, Math.min(QUIET, since + LONGEST - now)))
              }
              const watchers: Array<FSWatcher> = []
              const start = (path: string, matters: (name: string) => boolean) => {
                try {
                  // It may be gone, now or later. Then there is nothing more to tell.
                  const watcher = watch(path, { recursive: true }, (_, name) => {
                    if (name === null || matters(name)) onChange()
                  })
                  watcher.on('error', () => watcher.close())
                  watchers.push(watcher)
                } catch {}
              }
              start(folder, (name) => !isNoise(name))
              if (outer) start(outer, (name) => !isNoise(join('.git', name)))
              // What a push, fetch or stash changes. The other branches there are for other worktrees.
              if (shared)
                start(
                  join(shared, 'refs'),
                  (name) => (name.startsWith(`remotes${sep}`) || name === 'stash') && !isNoise(join('.git', name)),
                )
              return () => {
                clearTimeout(timer)
                for (const watcher of watchers) watcher.close()
              }
            }),
            (stop) => Effect.sync(stop),
          )
          return changed
        }),
        // Moving between panels and chats needn't start it again.
        idleTimeToLive: '30 seconds',
      })
      return Watch.of({
        changes: (folder) =>
          RcMap.get(folders, folder).pipe(
            Effect.flatMap(PubSub.subscribe),
            Effect.map((changes) => Stream.concat(Stream.succeed<void>(undefined), Stream.fromSubscription(changes))),
            Stream.unwrap,
          ),
      })
    }),
  )
}
