import { execFileSync } from 'node:child_process'
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { assert, it } from '@effect/vitest'
import { Effect, Exit, Layer, Stream } from 'effect'
import { Desktop } from '../src/backend/Desktop.ts'
import { Exec } from '../src/backend/Exec.ts'
import { runAction } from '../src/backend/git/actions.ts'
import { runBranchAction } from '../src/backend/git/branches.ts'
import { previewRestore, restoreCheckpoint, saveCheckpoint } from '../src/backend/git/checkpoints.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { ItemId, ThreadId } from '../src/shared/domain.ts'
import type { BranchAction, BranchEvent } from '../src/shared/rpc/branches.ts'
import { Commit, type GitAction, type GitEvent, type WayBack } from '../src/shared/rpc/git.ts'

// Git puts commits in order by their time: then a seed always gives the same steps.
const ENV: Env = { ...process.env, GIT_EDITOR: 'false', GIT_AUTHOR_DATE: '@1 +0000', GIT_COMMITTER_DATE: '@1 +0000' }
const Tools = Layer.mergeAll(
  Exec.layer.pipe(Layer.provide(Layer.sync(LoginEnv, () => Effect.succeed(ENV)))),
  Layer.succeed(Desktop, { trash: () => Effect.void, reveal: () => Effect.void, open: () => Effect.void }),
)

/** The same numbers for the same seed. */
const dice = (seed: number) => {
  let a = seed
  return (below: number) => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) % below
  }
}

const IGNORES = ['.env\n*.log\n', '*.log\n']
const NAMES = ['.env', '.env', '.env', 'a.txt', 'a.txt', 'dir', 'dir/x.txt', 'dir/x.log', 'a.txt/in.log', 'new.txt']
/** What somebody else does between the steps of the app. */
const OUTSIDE = ['write', 'write', 'write', 'delete', 'ignore', 'add', 'commit', 'force', 'solve'] as const
const APP = [
  ...['Commit', 'Stash', 'Pop', 'Switch', 'Switch', 'New branch', 'Merge', 'Rebase', 'Rebase', 'Continue', 'Abort'],
  ...['Pick', 'Revert', 'Revert', 'Reset', 'Undo', 'Message', 'Message', 'Restore', 'Restore'],
] as const

/** Every line that is ever written has a word of its own. */
const wordsIn = (text: string) => text.match(/T\d+_/g) ?? []
const thread = ThreadId.make('t')

const play = Effect.fnUntraced(function* (seed: number, steps: Array<string>) {
  const roll = dice(seed)
  const pick = <A>(all: ReadonlyArray<A>) => all[roll(all.length)] as A
  const root = yield* Effect.acquireRelease(
    Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'random-git-')))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  )
  const git = (args: ReadonlyArray<string>, input = '') =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', env: ENV, stdio: ['pipe', 'pipe', 'ignore'], input })
  const tryTo = (...args: ReadonlyArray<string>) => {
    try {
      return git(args)
    } catch {
      return ''
    }
  }
  const lines = (said: string) => said.split('\n').filter(Boolean)
  let count = 0
  const put = (path: string, text: string) => {
    // A file makes way for a folder, and a folder for a file.
    const above = lstatSync(join(root, dirname(path)), { throwIfNoEntry: false })
    if (above && !above.isDirectory()) rmSync(join(root, dirname(path)))
    if (lstatSync(join(root, path), { throwIfNoEntry: false })?.isDirectory())
      rmSync(join(root, path), { recursive: true })
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  const write = (path: string) => put(path, `T${++count}_\nT${++count}_\n`)

  const files = () =>
    new Map(
      readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && !/\/\.git(\/|$)/.test(entry.parentPath))
        .map((entry) => join(entry.parentPath, entry.name))
        .sort()
        .map((path) => [path.slice(root.length + 1), readFileSync(path, 'utf8')]),
    )
  const look = () => ({
    files: files(),
    index: git(['ls-files', '-s']),
    head: git(['rev-parse', '--symbolic-full-name', 'HEAD']) + git(['rev-parse', 'HEAD']),
    refs: git(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads', 'refs/tags']),
    stashes: git(['stash', 'list', '--format=%H']),
  })
  type Look = ReturnType<typeof look>
  const plain = (it: Look) => ({ ...it, files: Object.fromEntries(it.files) })

  const ways: Array<string> = []
  const contents = new Map<string, ReadonlyArray<string>>()
  /** All words that can still be got at. */
  const everything = ({ files, index, stashes }: Look) => {
    const objects = git(['rev-list', '--objects', '--no-object-names', '--all', ...lines(stashes), ...ways])
    const ids = [...lines(objects), ...lines(index).map((line) => line.split(' ')[1] ?? '')]
    const unread = [...new Set(ids)].filter((id) => !contents.has(id))
    for (const id of unread) contents.set(id, [])
    // Of trees and commits, there is nothing in it that looks like a word.
    let id = ''
    for (const line of git(['cat-file', '--batch'], unread.map((it) => `${it}\n`).join('')).split('\n')) {
      id = /^([0-9a-f]{40,}) \w+ \d+$/.exec(line)?.[1] ?? id
      if (wordsIn(line).length > 0) contents.set(id, [...(contents.get(id) ?? []), ...wordsIn(line)])
    }
    return new Set([...ids.flatMap((id) => contents.get(id) ?? []), ...[...files.values()].flatMap(wordsIn)])
  }

  const outside = (what: (typeof OUTSIDE)[number]) => {
    if (what === 'write') write(pick(NAMES))
    else if (what === 'delete') rmSync(join(root, pick([...files().keys(), 'none'])), { force: true })
    else if (what === 'ignore') put('.gitignore', pick(IGNORES))
    else if (what === 'add') tryTo('add', '-A')
    else if (what === 'commit') tryTo('commit', '-qam', `Agent ${++count}`)
    else if (what === 'solve') tryTo('add', ...lines(git(['diff', '--name-only', '--diff-filter=U'])))
    else {
      tryTo('add', '-f', '.env')
      tryTo('commit', '-qm', `Keys ${++count}`)
    }
  }

  git(['init', '-qb', 'main'])
  for (const [name, value] of [
    ['user.name', 'T'],
    ['user.email', 't@e'],
  ] as const)
    git(['config', name, value])
  put('.gitignore', IGNORES[0] ?? '')
  for (const path of ['a.txt', 'dir/x.txt']) write(path)
  git(['add', '.'])
  git(['commit', '-qm', 'First'])
  git(['branch', 'feature'])
  write('a.txt')
  write('.env')
  git(['add', '-f', '.'])
  git(['commit', '-qm', 'Second'])
  git(['switch', '-q', 'feature'])
  write('.env')

  const act = (action: GitAction) => Stream.runCollect(runAction(root, action))
  const branch = (action: BranchAction) => Stream.runCollect(runBranchAction(root, action))
  const stash = () => roll(2) === 0
  const messages: Array<{ readonly id: ItemId; readonly ignored: ReadonlyArray<string> }> = []
  const message = () => ItemId.make(`m${++count}`)
  let last: { readonly way: WayBack; readonly before: Look } | null = null
  let restored = null as { readonly undo: ItemId; readonly before: Look } | null
  const ignoredNow = () => lines(git(['ls-files', '-oi', '--exclude-standard']))

  for (let turn = 0; turn < 14; turn++) {
    // Half of what can be undone is undone at once.
    const undo = (last || restored) && roll(2) === 0 ? (last ? 'Undo' : 'Restore') : null
    for (let i = undo ? 0 : roll(4); i > 0; i--) {
      const what = pick(OUTSIDE)
      steps.push(what)
      outside(what)
      last = restored = null
    }
    const before = look()
    const isAllThere = git(['ls-files', '-d']) === ''
    const had = everything(before)
    const conflicted = new Set(lines(tryTo('diff', '--name-only', '--diff-filter=U')))
    const name = undo ?? pick(APP)
    steps.push(name)
    const [undone, back] = [last, restored]
    last = restored = null
    let events: ReadonlyArray<GitEvent | BranchEvent> = []
    const run = Effect.gen(function* () {
      if (name === 'Commit') {
        const all = tryTo('diff', '--cached', '--name-only') === '' ? { paths: null, open: [] } : null
        return yield* act({ _tag: 'Commit', message: `Mine ${++count}`, amend: null, all })
      }
      if (name === 'Stash') return yield* act({ _tag: 'Stash', name: '' })
      const [newest] = lines(before.stashes)
      if (name === 'Pop') return newest ? yield* act({ _tag: 'Unstash', commit: Commit.make(newest), drop: true }) : []
      if (name === 'Switch')
        return yield* branch({ _tag: 'Switch', name: pick(['main', 'feature']), isRemote: false, stash: stash() })
      if (name === 'New branch')
        return yield* branch({
          _tag: 'NewBranch',
          name: `b${++count}`,
          start: { _tag: 'Base', name: 'main' },
          stash: stash(),
        })
      if (name === 'Merge') return yield* act({ _tag: 'Update', base: 'main', how: 'merge' })
      if (name === 'Rebase') return yield* act({ _tag: 'Update', base: 'main', how: 'rebase' })
      if (name === 'Continue' || name === 'Abort') return yield* act({ _tag: name })
      if (name === 'Pick')
        return yield* branch({ _tag: 'CherryPick', commit: Commit.make(pick(lines(git(['rev-list', '--branches'])))) })
      const [tip = '', parent] = lines(git(['rev-list', '--first-parent', '--max-count=2', 'HEAD']))
      if (name === 'Revert') return yield* branch({ _tag: 'Revert', commit: Commit.make(tip) })
      if (name === 'Reset')
        return parent ? yield* branch({ _tag: 'Reset', commit: Commit.make(parent), tip: Commit.make(tip) }) : []
      if (name === 'Undo') return undone ? yield* branch({ _tag: 'GoBack', way: undone.way }) : []
      if (name === 'Message') {
        const [id, ignored] = [message(), ignoredNow()]
        yield* saveCheckpoint(root, thread, id)
        messages.push({ id, ignored })
      } else if (name === 'Restore') {
        const undo = message()
        const to = back?.undo ?? pick(messages)?.id
        if (to === undefined) return []
        const kept = messages.find(({ id }) => id === to)?.ignored ?? []
        const { changes } = yield* previewRestore(root, thread, to)
        yield* restoreCheckpoint(root, thread, to, undo, changes)
        const now = files()
        for (const path of kept)
          if (before.files.has(path)) assert.strictEqual(now.get(path), before.files.get(path), `${path} was ignored`)
        if (back) {
          const left = look()
          // What the undo put back stays when git ignores it.
          for (const path of ignoredNow()) if (!back.before.files.has(path)) left.files.delete(path)
          assert.deepStrictEqual(plain(left), plain(back.before), 'Undo of the undo is byte for byte')
        } else restored = { undo, before }
      }
      return []
    })
    const exit = yield* Effect.exit(run)
    if (Exit.isSuccess(exit)) events = exit.value
    else if (exit.cause.reasons.some(({ _tag }) => _tag === 'Die')) return yield* exit
    const now = look()

    const isRefused = Exit.isFailure(exit) || events.some(({ _tag }) => _tag === 'Blocked')
    // What a stash brings back may be there in part, and the stash stays.
    if (isRefused && name !== 'Pop')
      assert.deepStrictEqual(
        plain(now),
        plain(before),
        `${name} was refused${Exit.isFailure(exit) ? `: ${exit.cause}` : ''}`,
      )
    if (name === 'Undo' && undone && !isRefused)
      assert.deepStrictEqual(plain(now), plain(undone.before), 'Undo is byte for byte')
    for (const event of events) {
      const way = event._tag === 'Moved' || event._tag === 'Done' ? event.way : null
      if (way?._tag === 'Tip') ways.push(way.from, way.to)
      if (way?._tag === 'Loose') ways.push(way.commit)
      // A deleted file comes back when the step changes it, and stays then.
      const isWhole = isAllThere && name !== 'Continue' && name !== 'Abort'
      if (way?._tag === 'Tip' && isWhole) last = { way, before }
    }
    const have = everything(now)
    // The question before an abort says that what was solved goes.
    const may = name === 'Abort' ? [...conflicted].flatMap((path) => wordsIn(before.files.get(path) ?? '')) : []
    const lost = [...had].filter((word) => !have.has(word) && !may.includes(word))
    const where = [...before.files].filter(([, text]) => lost.some((word) => text.includes(word))).map(([path]) => path)
    assert.deepStrictEqual(lost, [], `${name} lost what was in ${where.join(', ') || 'the index or a commit'}`)
  }
}, Effect.scoped)

const SEEDS = (process.env.SEEDS ?? '4 9 36 67').split(' ').map(Number)
for (const seed of SEEDS)
  it.live(`git loses nothing by the steps of the app, used at random (${seed})`, () =>
    Effect.gen(function* () {
      const steps: Array<string> = []
      const exit = yield* Effect.exit(play(seed, steps))
      if (Exit.isFailure(exit)) assert.fail(`${steps.join(', ')}: ${exit.cause}`)
    }).pipe(Effect.provide(Tools)),
  )
