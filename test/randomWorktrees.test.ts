import { execFileSync } from 'node:child_process'
import {
  existsSync,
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
import { Effect, Exit, Layer } from 'effect'
import { Exec } from '../src/backend/Exec.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import * as Repo from '../src/backend/worktrees/repo.ts'

const ENV: Env = {
  ...process.env,
  GIT_EDITOR: 'true',
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@e',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@e',
  GIT_CONFIG_GLOBAL: '/dev/null',
}
const Tools = Exec.layer.pipe(Layer.provide(Layer.succeed(LoginEnv, Effect.succeed(ENV))))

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
const wordsIn = (text: string) => text.match(/T\d+_/g) ?? []
const NAMES = ['a.txt', 'a.txt', 'dir/x.txt', 'new.txt', 'dir/new/y.txt', 'x.log', 'näw file.txt']
const OUTSIDE = [
  ...['write', 'write', 'write', 'write', 'delete', 'add', 'commit', 'commit', 'commit', 'ignore', 'hide', 'keep'],
  ...[
    'detach',
    'switch',
    'branch',
    'stash',
    'merge',
    'rebase',
    'autostash',
    'go on',
    'abort',
    'pick',
    'reset',
    'amend',
  ],
  ...['push', 'fetch', 'land', 'squash', 'squash', 'nested', 'move', 'gone', 'lock', 'tag'],
] as const

/** Whatever happens in the worktrees of a repo: what the app says is lost when one goes is all that is lost. */
const play = Effect.fnUntraced(function* (seed: number, steps: Array<string>) {
  const roll = dice(seed)
  const pick = <A>(all: ReadonlyArray<A>) => all[roll(all.length)] as A
  const dir = yield* Effect.acquireRelease(
    Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'random-trees-')))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  )
  const shop = join(dir, 'shop')
  const git = (cwd: string, ...args: ReadonlyArray<string>) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', env: ENV, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1e8 })
  const tryTo = (cwd: string, ...args: ReadonlyArray<string>) => {
    try {
      return git(cwd, ...args)
    } catch {
      return ''
    }
  }
  const lines = (said: string) => said.split('\n').filter(Boolean)
  let count = 0
  const write = (folder: string, path: string) => {
    const at = join(folder, path)
    mkdirSync(dirname(at), { recursive: true })
    writeFileSync(at, `T${++count}_\nsame\nT${++count}_\n`)
  }
  git(dir, 'init', '-q', '--bare', '-b', 'main', 'remote.git')
  git(dir, 'clone', '-q', 'remote.git', 'shop')
  for (const path of ['a.txt', 'dir/x.txt']) write(shop, path)
  writeFileSync(join(shop, '.gitignore'), '*.log\n')
  git(shop, 'add', '.')
  git(shop, 'commit', '-qm', 'First')
  git(shop, 'push', '-qu', 'origin', 'main')
  git(shop, 'remote', 'set-head', 'origin', 'main')

  const listed = () => Repo.listWorktrees(shop, [shop])
  const branches = () => lines(git(shop, 'for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads'))
  const filesOf = (folder: string) =>
    existsSync(folder)
      ? readdirSync(folder, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile() && !/\/\.git(\/|$)/.test(`${entry.parentPath}/${entry.name}`))
          .map((entry) => join(entry.parentPath, entry.name))
      : []
  /** The words in every commit that a ref of a repo still finds. */
  const wordsOfRefs = (repo: string, ...more: ReadonlyArray<string>) => {
    if (git(repo, 'for-each-ref', '--count=1') === '' && more.length === 0) return []
    const ids = lines(
      tryTo(
        repo,
        'rev-list',
        '--objects',
        '--no-object-names',
        '--all',
        ...more,
        ...lines(tryTo(repo, 'stash', 'list', '--format=%H')),
      ),
    )
    const said = execFileSync('git', ['cat-file', '--batch'], {
      cwd: repo,
      env: ENV,
      input: ids.join('\n'),
      maxBuffer: 1e8,
    })
    return wordsIn(said.toString())
  }

  const outside = (what: (typeof OUTSIDE)[number], at: string) => {
    if (!existsSync(at)) return
    const others = branches()
    if (what === 'write') write(at, pick(NAMES))
    else if (what === 'delete') rmSync(join(at, pick(NAMES)), { force: true })
    else if (what === 'add') tryTo(at, 'add', '-A')
    else if (what === 'commit') {
      tryTo(at, 'add', '-A')
      tryTo(at, 'commit', '-qm', `Work ${++count}`)
    } else if (what === 'ignore') writeFileSync(join(at, '.gitignore'), pick(['*.log\n', '*.log\nnew.txt\n', '']))
    else if (what === 'hide')
      tryTo(at, 'update-index', pick(['--assume-unchanged', '--skip-worktree']), pick(['a.txt', 'dir/x.txt']))
    else if (what === 'keep') tryTo(at, 'config', 'status.showUntrackedFiles', pick(['no', 'normal']))
    else if (what === 'detach') tryTo(at, 'switch', '-q', '--detach')
    else if (what === 'switch') tryTo(at, 'switch', '-q', pick(others))
    else if (what === 'branch') tryTo(at, 'switch', '-qc', `own-${++count}`)
    else if (what === 'stash') tryTo(at, 'stash', '-u')
    else if (what === 'merge') tryTo(at, 'merge', '-q', pick(others))
    else if (what === 'rebase') tryTo(at, 'rebase', '-q', pick(others))
    else if (what === 'autostash') tryTo(at, pick(['rebase', 'merge']), '-q', '--autostash', pick(others))
    else if (what === 'go on') {
      tryTo(at, 'add', '-A')
      tryTo(at, 'rebase', '--continue')
      tryTo(at, 'merge', '--continue')
    } else if (what === 'abort') tryTo(at, pick(['rebase', 'merge']), '--abort')
    else if (what === 'pick') tryTo(at, 'cherry-pick', pick(others))
    else if (what === 'reset') tryTo(at, 'reset', '-q', '--soft', 'HEAD~1')
    else if (what === 'amend') tryTo(at, 'commit', '-q', '--amend', '--allow-empty', '-am', `Amended ${++count}`)
    else if (what === 'push') tryTo(at, 'push', '-qfu', 'origin', 'HEAD')
    else if (what === 'fetch') tryTo(at, 'fetch', '-qp')
    else if (what === 'tag') tryTo(at, 'tag', `v${++count}`)
    else if (what === 'land' || what === 'squash') {
      // As GitHub does it: on the server, from what was pushed.
      const from = pick(others)
      const tree = lines(tryTo(shop, 'merge-tree', '--write-tree', 'origin/main', from))[0]
      const more = what === 'land' ? ['-p', from] : []
      if (tree?.length !== 40) return
      const made = tryTo(shop, 'commit-tree', tree, '-p', 'origin/main', ...more, '-m', `Landed ${++count}`).trim()
      if (made) tryTo(shop, 'push', '-q', 'origin', `${made}:refs/heads/main`)
    } else if (what === 'nested') {
      const inner = join(at, 'inner')
      if (existsSync(inner)) return
      mkdirSync(inner)
      git(inner, 'init', '-q')
      write(inner, 'i.txt')
      if (roll(2) === 0) {
        git(inner, 'add', '.')
        git(inner, 'commit', '-qm', 'Inner')
      }
    } else if (what === 'lock') tryTo(shop, 'worktree', roll(2) === 0 ? 'lock' : 'unlock', at)
    else if (what === 'move' && at !== shop) tryTo(shop, 'worktree', 'move', at, join(dir, `moved-${++count}`))
    else if (what === 'gone' && at !== shop && roll(3) === 0) rmSync(at, { recursive: true })
  }

  for (let turn = 0; turn < 45; turn++) {
    const all = yield* listed()
    const at = roll(6) === 0 ? shop : (pick([...all.filter(({ path }) => path !== shop), { path: shop }])?.path ?? shop)
    if (roll(15) === 0 || all.length < 2) {
      const branch = roll(4) === 0 ? pick(branches()) : `new-${++count}`
      steps.push(`add ${branch}`)
      const before = new Map(filesOf(dir).map((path) => [path, readFileSync(path, 'utf8')]))
      yield* Effect.exit(Repo.addWorktree(shop, branch, Effect.void))
      for (const [path, text] of before)
        if (!path.includes('/remote.git/'))
          assert.strictEqual(existsSync(path) && readFileSync(path, 'utf8'), text, `${path} after an add`)
      continue
    }
    if (roll(12) > 0) {
      const what = pick(OUTSIDE)
      steps.push(`${what} in ${at.slice(dir.length + 1)}`)
      outside(what, at)
      continue
    }
    const worktree = pick(all.filter(({ fixed }) => fixed === null))
    if (!worktree) continue
    const { branch, gone, path } = worktree
    const base = yield* Repo.defaultBranch(shop)
    const { loss, merged } = yield* Repo.inspect(shop, worktree, base, () => Effect.succeed(false))
    steps.push(`remove ${path.slice(dir.length + 1)} (${JSON.stringify(loss)}, ${merged ? 'merged' : 'not merged'})`)
    const ignored = new Set(
      gone
        ? []
        : [...lines(git(path, '-c', 'core.quotePath=false', 'ls-files', '-oi', '--exclude-standard'))].map((it) =>
            join(path, it),
          ),
    )
    const open = gone
      ? []
      : filesOf(path)
          .filter((file) => !ignored.has(file))
          .map((file) => [file, wordsIn(readFileSync(file, 'utf8'))] as const)
    const ofGit = gone ? '' : git(path, 'rev-parse', '--absolute-git-dir').trim()
    const putAway = ['rebase-merge/autostash', 'rebase-apply/autostash', 'MERGE_AUTOSTASH']
      .map((name) => join(ofGit, name))
      .filter((note) => !gone && existsSync(note))
      .flatMap((note) => wordsOfRefs(shop, readFileSync(note, 'utf8').trim()))
    const isStaged = gone ? '' : tryTo(path, 'write-tree').trim()
    const stagedWords = isStaged === '' ? [] : wordsOfRefs(shop, isStaged)
    const committed = gone ? [] : wordsOfRefs(shop, tryTo(path, 'rev-parse', 'HEAD').trim())
    const tip = branch === null ? [] : filesInTree(git, shop, `refs/heads/${branch}`)
    const kept = [...wordsOfRefs(shop)]
    const elsewhere = new Map(
      filesOf(dir)
        .filter((file) => !file.startsWith(`${path}/`) && !/\/remote\.git\//.test(file))
        .map((file) => [file, readFileSync(file, 'utf8')]),
    )
    const refs = lines(git(shop, 'for-each-ref', '--format=%(refname) %(objectname)'))
    yield* Repo.removeWorktree(shop, path, loss.files + loss.repositories > 0)
    assert.isFalse(existsSync(path), 'It is gone')
    const isDeleted = merged && branch !== null
    if (isDeleted) yield* Repo.deleteBranch(shop, branch)
    for (const [file, text] of elsewhere)
      assert.strictEqual(existsSync(file) && readFileSync(file, 'utf8'), text, `${file} of another`)
    const now = lines(git(shop, 'for-each-ref', '--format=%(refname) %(objectname)'))
    assert.deepStrictEqual(
      refs.filter((ref) => !now.includes(ref) && !ref.startsWith(`refs/heads/${branch} `)),
      [],
      'Other refs stay',
    )
    const left = new Set(wordsOfRefs(shop))
    const lost = (words: ReadonlyArray<string>) => [...new Set(words)].filter((word) => !left.has(word))
    const told: ReadonlyArray<string> = loss.commits > 0 ? committed : []
    const lostFrom = open.filter(([, words]) => lost(words).some((word) => !told.includes(word))).map(([file]) => file)
    const inside = lostFrom.filter((file) => file.startsWith(`${path}/inner/`))
    assert.isAtLeast(loss.files, lostFrom.length - inside.length, `Files that it told of, and not of all: ${lostFrom}`)
    assert.isAtLeast(loss.repositories, Math.min(inside.length, 1), 'It told of the repo inside')
    if (loss.files === 0) {
      assert.deepStrictEqual(lost(putAway), [], 'Nor what git put away')
      assert.deepStrictEqual(
        lost(stagedWords).filter((word) => !kept.includes(word) && !told.includes(word)),
        [],
        'Nor what was staged',
      )
    }
    if (loss.commits === 0)
      assert.deepStrictEqual(
        lost(committed).filter((word) => !kept.includes(word)),
        [],
        'Nor a commit',
      )
    if (isDeleted) assert.deepStrictEqual(lost(tip), [], 'A merged branch is elsewhere')
  }
}, Effect.scoped)

const filesInTree = (git: (cwd: string, ...args: ReadonlyArray<string>) => string, cwd: string, ref: string) =>
  wordsIn(git(cwd, 'grep', '-h', '-E', 'T[0-9]+_', ref))

const SEEDS = (process.env.SEEDS ?? '3007 3022 3076').split(' ').map(Number)
for (const seed of SEEDS)
  it.live(`says all that is lost with a worktree (${seed})`, () =>
    Effect.gen(function* () {
      const steps: Array<string> = []
      const exit = yield* Effect.exit(play(seed, steps))
      if (Exit.isFailure(exit)) assert.fail(`${steps.join(', ')}: ${exit.cause}`)
    }).pipe(Effect.provide(Tools)),
  )
