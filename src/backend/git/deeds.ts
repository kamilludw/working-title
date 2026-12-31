import { tmpdir } from 'node:os'
import { dirname, relative, resolve } from 'node:path'
import { Effect } from 'effect'
import type { Wrote } from '../../shared/did.ts'
import { realOf } from '../claude/held.ts'
import type { EndedCall, WrittenFile } from '../Driver.ts'
import { isInside } from '../files/paths.ts'
import { memories, memoryDirOf, repoRoot } from '../SharedContext.ts'
import { readHead, topOf } from '../worktrees/head.ts'
import { tryGit } from './git.ts'
import { pushedBy } from './pushed.ts'

/** With the checkout that a file is in, if that is another than the one at `top` and its diff shows the file. */
const withOwn = Effect.fnUntraced(function* (top: string, wrote: Wrote) {
  const own = yield* Effect.promise(() => topOf(dirname(wrote.path)))
  const path = relative(own, wrote.path)
  if (own === top || path.startsWith('.git/')) return wrote
  // Neither 0 nor 1 where there is no repo. It can't even start in a folder that is gone.
  const said = yield* Effect.orElseSucceed(tryGit(['check-ignore', '-q', '--', path], { cwd: own }), () => null)
  return said?.code === 1 ? { ...wrote, shownIn: own } : wrote
})

/** Of files that an agent wrote, those that no diff of the repo at `folder` shows. Not what is there only for a while. */
const notInDiff = Effect.fnUntraced(function* (folder: string, written: ReadonlyArray<WrittenFile>) {
  const root = yield* Effect.orElseSucceed(repoRoot(folder), () => folder)
  const { files, passing, top } = yield* Effect.promise(async () => ({
    files: await Promise.all(
      written.map(async (file) => ({ ...file, path: await realOf(resolve(folder, file.path)) })),
    ),
    // The memory of this repo can be a link to a folder of Claude's own.
    passing: await Promise.all([tmpdir(), '/tmp', memories(), memoryDirOf(root)].map(realOf)),
    top: await topOf(await realOf(folder)),
  }))
  // Git takes none at all when one is outside.
  const inside = files.flatMap(({ path }) => (isInside(top, path) ? [relative(top, path)] : []))
  const input = inside.map((path) => `${path}\0`).join('')
  const said = inside.length === 0 ? null : yield* tryGit(['check-ignore', '-z', '--stdin'], { cwd: top, input })
  const ignored = new Set(said?.stdout.split('\0'))
  const unseen = files.flatMap((file): ReadonlyArray<Wrote> => {
    const own = relative(top, file.path)
    if (isInside(top, file.path)) return ignored.has(own) || own.startsWith('.git/') ? [{ _tag: 'Wrote', ...file }] : []
    return passing.some((folder) => isInside(folder, file.path)) ? [] : [{ _tag: 'Wrote', ...file }]
  })
  return yield* Effect.forEach(unseen, (wrote) => withOwn(top, wrote), { concurrency: 8 })
})

/** What a call did that the changes of a chat in `folder` don't show. */
export const deedsOf = Effect.fnUntraced(function* (folder: string, call: Exclude<EndedCall, { _tag: 'Tool' }>) {
  if (call._tag === 'Edit') return yield* notInDiff(folder, call.files)
  const pushes = pushedBy(call.line, call.output)
  if (pushes.length === 0) return pushes
  const head = yield* readHead(yield* Effect.promise(() => topOf(folder)))
  // The panel says of that branch how far the server has it.
  return pushes.filter(({ how, ref }) => how !== 'branch' || head._tag !== 'Branch' || ref !== head.name)
})
