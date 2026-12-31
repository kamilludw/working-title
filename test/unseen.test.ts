import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { claudeMemoryDir, useClaudes } from '../src/backend/context/claudeMemory.ts'
import { Exec } from '../src/backend/Exec.ts'
import { deedsOf } from '../src/backend/git/deeds.ts'
import { pushedBy } from '../src/backend/git/pushed.ts'
import { saidIn } from '../src/backend/handOver.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { findMemory } from '../src/backend/SharedContext.ts'
import { alsoIn, alsoText } from '../src/renderer/also.ts'
import { summaryOf, toRows } from '../src/renderer/rows.ts'
import { type Deed, type Item, type ItemContent, ItemId, ThreadId } from '../src/shared/domain.ts'

const layer = Exec.layer.pipe(Layer.provide(Layer.succeed(LoginEnv, Effect.succeed(process.env as Env))))

const LINES = ` + ac67ba2...fd8eaf4 fix/limits -> fix/limits (forced update)
 - [deleted]         fix/limits
 * [new tag]         v1 -> v1
   3cc6e31..1d32ad1  HEAD -> main`
const TO = 'To github.com:acme/shop.git'
const FROM = 'From github.com:acme/shop'
const named = (line: string, output: string) => pushedBy(line, output).map(({ how, ref }) => `${how} ${ref}`)
const ALL = ['forced fix/limits', 'deleted fix/limits', 'tag v1', 'branch main']

describe('what a push did that no diff shows', () => {
  it('is read from what git printed, whole or cut', () => {
    assert.deepStrictEqual(named('git push', `${TO}\n${LINES}`), ALL)
    assert.deepStrictEqual(named('make && git -C ../shop push -f 2>&1 | tail -4', LINES), ALL)
    // As an agent trims it, with the colours of the user's settings.
    assert.deepStrictEqual(named('git push', LINES.trim()), ALL)
    assert.deepStrictEqual(named('git push', `${TO}\n\x1b[33m + ac67ba2...fd8eaf4 a -> a (forced update)\x1b[m`), [
      'forced a',
    ])
    assert.deepStrictEqual(named('git push', `${TO}\n * [new branch]      HEAD -> next`), ['branch next'])
  })

  it('is nothing after a fetch, a push that was refused or only tried, or without one', () => {
    const fetched = `${FROM}\n + ac67ba2...fd8eaf4 main       -> origin/main  (forced update)\n * [new tag]         v1         -> v1`
    assert.deepStrictEqual(named('git fetch', fetched), [])
    assert.deepStrictEqual(named('git fetch --tags && git push', `${fetched}\nEverything up-to-date`), [])
    assert.deepStrictEqual(named('git fetch --tags && git push', `${fetched}\n${TO}\n * [new tag]  v2 -> v2`), [
      'tag v2',
    ])
    // Nobody can tell which of the two printed that.
    assert.deepStrictEqual(named('(git fetch --tags; git push) | tail -1', ' * [new tag]         v1 -> v1'), [])
    const refused = `${TO}
 ! [rejected]        main -> main (fetch first)
 ! [remote rejected] v1 -> v1 (protected)
 = [up to date]      next -> next
error: failed to push some refs`
    assert.deepStrictEqual(named('git push', refused), [])
    assert.deepStrictEqual(named('git push --dry-run', `${TO}\n${LINES}`), [])
    assert.deepStrictEqual(named('git push -n && git push', `${TO}\n${LINES}\n${TO}\n${LINES}`), ALL)
    assert.deepStrictEqual(named('cat push.log', `${TO}\n${LINES}`), [])
    assert.deepStrictEqual(named('git push', `To /private/tmp/try/remote.git\n${LINES}`), [])
  })
})

describe('a file that no diff shows', () => {
  it.effect('is one that git ignores or that lies elsewhere, but not what is there only for a while', () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'unseen-')))),
        (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
      )
      const root = join(dir, 'shop')
      mkdirSync(join(root, 'src'), { recursive: true })
      execFileSync('git', ['init', '-q'], { cwd: root })
      writeFileSync(join(root, '.gitignore'), '.env\n')
      writeFileSync(join(root, '.env'), 'x')
      symlinkSync(root, join(dir, 'link'))
      const find = (path: string, folder = root) => deedsOf(folder, { _tag: 'Edit', files: [{ path }], step: null })
      const ignored = [{ _tag: 'Wrote' as const, path: join(root, '.env') }]
      assert.deepStrictEqual(yield* find(join(root, '.env')), ignored)
      assert.deepStrictEqual(yield* find('../.env', join(root, 'src')), ignored)
      assert.deepStrictEqual(yield* find(join(dir, 'link/.env')), ignored)
      assert.deepStrictEqual(yield* find(join(root, '.git/hooks/pre-push')), [
        { _tag: 'Wrote', path: join(root, '.git/hooks/pre-push') },
      ])
      const elsewhere = join(homedir(), 'no such folder/a.ts')
      assert.deepStrictEqual(yield* find(elsewhere), [{ _tag: 'Wrote', path: elsewhere }])
      assert.deepStrictEqual(yield* find(elsewhere, dir), [{ _tag: 'Wrote', path: elsewhere }])
      const memory = join(homedir(), '.agents/memory/shop/no-such.md')
      for (const path of [
        'src/a.ts',
        join(root, 'src/a.ts'),
        join(dir, 'link/src/a.ts'),
        '/tmp/x',
        join(dir, 'x'),
        memory,
      ])
        assert.deepStrictEqual(yield* find(path), [], path)

      // The branch that is checked out is in the window anyway.
      const output = `${TO}\n   3cc6e31..1d32ad1  main -> main\n * [new branch]  next -> next`
      const call = { _tag: 'Command', line: 'git push', output, since: 0, step: null } as const
      const refs = Effect.map(deedsOf(join(root, 'src'), call), (deeds) =>
        deeds.map((deed) => deed._tag === 'Pushed' && deed.ref),
      )
      writeFileSync(join(root, '.git/HEAD'), 'ref: refs/heads/main\n')
      assert.deepStrictEqual(yield* refs, ['next'])
      writeFileSync(join(root, '.git/HEAD'), 'ref: refs/heads/next\n')
      assert.deepStrictEqual(yield* refs, ['main'])
    }).pipe(Effect.provide(layer)),
  )
})

describe('a note in the shared memory', () => {
  it.effect('is not named, also when Claude’s own folder is that memory', () =>
    Effect.gen(function* () {
      const before = process.env.HOME
      const home = yield* Effect.acquireRelease(
        Effect.sync(() => realpathSync(mkdtempSync('/private/var/tmp/unseen-'))),
        (path) =>
          Effect.sync(() => {
            process.env.HOME = before
            rmSync(path, { recursive: true, force: true })
          }),
      )
      process.env.HOME = home
      const [shop, claudes] = [join(home, 'shop'), claudeMemoryDir(join(home, 'shop'))]
      for (const folder of [join(shop, '.git'), claudes]) mkdirSync(folder, { recursive: true })
      writeFileSync(join(shop, '.git/HEAD'), 'ref: refs/heads/main')
      const find = (path: string) => deedsOf(shop, { _tag: 'Edit', files: [{ path }], step: null })
      assert.deepStrictEqual(yield* find(join(yield* findMemory(shop), 'tea.md')), [])
      const note = join(claudes, 'tea.md')
      assert.deepStrictEqual(yield* find(note), [{ _tag: 'Wrote', path: note }])
      yield* useClaudes(shop, undefined)
      assert.strictEqual(yield* findMemory(shop), claudes)
      assert.deepStrictEqual(yield* find(note), [])
    }).pipe(Effect.provide(layer)),
  )
})

describe('a file in a worktree in a folder that git ignores', () => {
  it.effect('is named until the chat goes there, unless it is ignored there too', () =>
    Effect.gen(function* () {
      const root = yield* Effect.acquireRelease(
        Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'unseen-')))),
        (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
      )
      const git = (...args: ReadonlyArray<string>) =>
        execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e', ...args], { cwd: root })
      git('init', '-q')
      writeFileSync(join(root, '.gitignore'), '.env\n.claude/worktrees/\n')
      git('add', '.')
      git('commit', '-qm', 'first')
      const tree = join(root, '.claude/worktrees/x')
      git('worktree', 'add', '-q', tree)
      const files = ['a.ts', '.env'].map((name) => ({ path: join(tree, name) }))
      const items = (yield* deedsOf(root, { _tag: 'Edit', files, step: null })).map((deed) => did(deed))
      const namedIn = (top: string) => alsoIn(items, top).flatMap(({ links }) => links.map(({ about }) => about))
      assert.deepStrictEqual(namedIn(root), [join(tree, 'a.ts'), join(tree, '.env')])
      assert.deepStrictEqual(namedIn(tree), [join(tree, '.env')])
    }).pipe(Effect.provide(layer)),
  )
})

let count = 0
const item = (content: ItemContent): Item => ({ id: ItemId.make(`i${count++}`), status: 'completed', content })
const step = ItemId.make('step')
const did = (deed: Deed, by: ItemId | null = step) => item({ _tag: 'Did', deed, ...(by && { step: by }) })
const wrote = (path: string, by: ItemId | null = step) => did({ _tag: 'Wrote', path }, by)
const pushed = (how: 'forced' | 'deleted' | 'tag' | 'branch', ref: string) => did({ _tag: 'Pushed', how, ref })
const comment = (url: string) => item({ _tag: 'Sent', what: 'comment', text: 'Hi', url })
const top = '/Users/me/shop'

describe('the line above the changes', () => {
  it('names what was pushed and where was written, and counts texts and what is a lot', () => {
    const env = did({ _tag: 'Wrote', path: `${top}/.env` })
    const items = [
      wrote('/Users/me/.zshrc'),
      comment('a'),
      env,
      pushed('forced', 'fix/limits'),
      pushed('forced', 'fix/limits'),
      pushed('deleted', 'old'),
      ...['v1', 'v2'].map((ref) => pushed('tag', ref)),
      comment('b'),
    ]
    assert.strictEqual(
      alsoText(alsoIn(items, top)),
      'force-pushed fix/limits, deleted old on the server, pushed tags v1, v2, wrote ~/.zshrc, .env, 2 comments',
    )
    assert.deepStrictEqual(alsoIn(items, top).at(-1)?.links[0]?.at, items.at(-1)?.id)
    const many = ['a', 'b', 'c', 'd'].map((name) => wrote(`/etc/${name}`, null))
    const [part] = alsoIn(many, top)
    assert.deepStrictEqual([part?.links[0]?.text, part?.links[0]?.at], ['4 files elsewhere', many.at(-1)?.id])
    assert.strictEqual(
      alsoText(
        alsoIn(
          ['a', 'b', 'c', 'd'].map((ref) => pushed('tag', ref)),
          top,
        ),
      ),
      'pushed 4 tags',
    )
  })

  it('says what became of a file last, and nothing of one that the diff shows since the chat went there', () => {
    const [path, file] = ['/etc/a', '/Users/me/other/a.ts']
    const there = did({ _tag: 'Wrote', path: file, shownIn: '/Users/me/other' })
    const items = [wrote(path), did({ _tag: 'Wrote', path, deleted: true }), there]
    assert.strictEqual(alsoText(alsoIn(items, top)), 'wrote ~/other/a.ts, deleted /etc/a')
    assert.strictEqual(alsoText(alsoIn(items, '/Users/me/other')), 'deleted /etc/a')
  })
})

describe('what no diff shows, in the chat', () => {
  it('is a line, together with what others got, unless its step says so', () => {
    const items = [wrote('/etc/a'), pushed('tag', 'v1'), comment('a'), wrote('/etc/b', null)]
    const rows = toRows(items)
    assert.deepStrictEqual(
      rows.map(({ items }) => items.length),
      [3],
    )
    assert.strictEqual(summaryOf(rows[0]?.items ?? []), 'Pushed tag v1, wrote /etc/b, wrote 1 comment')
  })

  it('still leads to its step in a chat that its fork is merged into', () => {
    const [merged] = saidIn(ThreadId.make('fork'), [pushed('tag', 'v1')])
    assert.deepInclude(merged?.content, { step: ItemId.make('fork/step') })
  })
})
