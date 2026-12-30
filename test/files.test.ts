import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, assert, beforeEach, describe, it } from '@effect/vitest'
import { Effect, flow, Layer, Result, Stream } from 'effect'
import { Desktop } from '../src/backend/Desktop.ts'
import { Exec } from '../src/backend/Exec.ts'
import { create, filesHandlers, move, readContent, readNow, saveText } from '../src/backend/files/files.ts'
import { listFiles, listFolder } from '../src/backend/files/list.ts'
import { isInside, toChange, toRead } from '../src/backend/files/paths.ts'
import { findReplaceable } from '../src/backend/files/replace.ts'
import { search } from '../src/backend/files/search.ts'
import { following, Watcher } from '../src/backend/files/Watcher.ts'
import { recase } from '../src/backend/git/recase.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { filesNaming } from '../src/backend/language/uses.ts'
import { Threads } from '../src/backend/Threads.ts'
import { unreadable } from '../src/backend/unreadable.ts'
import { Watch } from '../src/backend/Watch.ts'
import { type Item, ItemId, type Place, ProjectId, ThreadId } from '../src/shared/domain.ts'
import type { Rejected } from '../src/shared/rejected.ts'
import {
  type FileNow,
  type FolderEntry,
  type SaveResult,
  type SearchFolder,
  type SearchMatch,
  type SearchResult,
  WHOLE,
} from '../src/shared/rpc/files.ts'
import { soon } from './soon.ts'

type Listed = Result.Result<ReadonlyArray<FolderEntry>, Rejected>
type Listing = Stream.Stream<Listed, Rejected>
const namesIn = Result.match({
  onSuccess: (entries: ReadonlyArray<FolderEntry>) => entries.map(({ name }) => name).join(' '),
  onFailure: ({ message }: Rejected) => message,
})

let home: string
let root: string
const write = (path: string, text: string | Uint8Array) => {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), text)
}
const read = (path: string) => readFileSync(join(root, path), 'utf8')
const git = (...args: ReadonlyArray<string>) => execFileSync('git', args, { cwd: root })
const commit = () => {
  git('add', '-A')
  git('-c', 'user.name=T', '-c', 'user.email=t@e', 'commit', '-qm', 'x')
}
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'files-')))
  root = join(home, 'shop')
  mkdirSync(root)
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

const tools = Exec.layer.pipe(Layer.provideMerge(Layer.sync(LoginEnv, () => Effect.succeed(process.env as Env))))
/** With handlers for `root`. */
const provided = flow(
  Effect.scoped,
  Effect.provide(Watcher.layer),
  Effect.provide(Watch.layer),
  Effect.provide(tools),
  Effect.provideServiceEffect(
    Threads,
    Effect.sync(() => ({ folderOf: () => Effect.succeed(root) }) as unknown as Threads['Service']),
  ),
  Effect.provideService(Desktop, { trash: () => Effect.void, reveal: () => Effect.void, open: () => Effect.void }),
)
const plain = { matchCase: false, wholeWord: false, regex: false }
const refused = (work: Promise<unknown>, pattern: RegExp) =>
  work.then(
    () => assert.fail('was not refused'),
    (error) => assert.match(error.message, pattern),
  )
const textOf = async (path: string) => {
  const content = await readContent(root, path)
  if (content._tag !== 'Text') return assert.fail(`${path} is ${content._tag}`)
  return content
}

describe('paths', () => {
  it('are inside a folder, or the folder itself', () => {
    for (const path of ['/shop', '/shop/a', '/shop/a/../b', '/shop/..x', '/shop/..x/a'])
      assert.isTrue(isInside('/shop', path), path)
    for (const path of ['/', '/shop/..', '/shop/../x', '/shopping', '/etc/hosts'])
      assert.isFalse(isInside('/shop', path), path)
  })
  it('stay in the folder, also through links, and out of git’s own', async () => {
    write('src/a.ts', '')
    mkdirSync(join(home, 'secret'))
    writeFileSync(join(home, 'secret/key'), 'k')
    symlinkSync('../secret', join(root, 'out'))
    symlinkSync('src', join(root, 'in'))
    git('init', '-q')
    symlinkSync('.git/config', join(root, 'config'))

    for (const path of ['../secret/key', '/etc/hosts', 'src/../../secret/key'])
      await refused(toRead(root, path), /outside/)
    for (const path of ['.git/config', '.GIT/config', 'config', 'src/.git/hooks/x'])
      await refused(path === 'src/.git/hooks/x' ? toChange(root, path) : toRead(root, path), /belongs to git/)
    await refused(toChange(root, ''), /the folder itself/)

    // Reading follows links, as every tool does. Changing doesn't leave.
    assert.strictEqual((await textOf('out/key')).text, 'k')
    const { version } = await textOf('out/key')
    await refused(saveText(root, 'out/key', 'x', version), /link to somewhere outside/)
    await refused(create(root, 'out/new/deep', 'file'), /link to somewhere outside/)
    await refused(move(root, 'src/a.ts', 'out/a.ts'), /link to somewhere outside/)
    assert.strictEqual(await toChange(root, 'out'), join(root, 'out'))
    assert.strictEqual(await toChange(root, 'in/a.ts'), join(root, 'src/a.ts'))
  })
})

describe('text files', () => {
  it('keep their mark, line endings, last line and mode', async () => {
    write('dos.txt', '\uFEFFa\r\nb')
    chmodSync(join(root, 'dos.txt'), 0o755)
    const { text, version } = await textOf('dos.txt')
    assert.strictEqual(text, 'a\nb')
    const result = await saveText(root, 'dos.txt', 'a\nnew\nb', version)
    assert.strictEqual(read('dos.txt'), '\uFEFFa\r\nnew\r\nb')
    assert.strictEqual(statSync(join(root, 'dos.txt')).mode & 0o777, 0o755)
    assert.strictEqual(result._tag === 'Saved' && result.version, (await textOf('dos.txt')).version)

    write('mixed.txt', 'a\r\nb\nc\rd\n')
    const mixed = await textOf('mixed.txt')
    assert.strictEqual(mixed.text, 'a\r\nb\nc\rd\n')
    await saveText(root, 'mixed.txt', `${mixed.text}e`, mixed.version)
    assert.strictEqual(read('mixed.txt'), 'a\r\nb\nc\rd\ne')
  })

  it('are saved through a link whose file was deleted, but not outside or in git’s own', async () => {
    git('init', '-q')
    mkdirSync(join(root, 'docs'))
    symlinkSync('../AGENTS.md', join(root, 'docs/CLAUDE.md'))
    symlinkSync('docs/CLAUDE.md', join(root, 'chain.md'))
    symlinkSync('docs', join(root, 'in'))
    for (const path of ['docs/CLAUDE.md', 'chain.md', 'in/CLAUDE.md']) {
      assert.strictEqual((await saveText(root, path, path, null))._tag, 'Saved', path)
      assert.strictEqual(read('AGENTS.md'), path)
      // Somebody put it back.
      assert.strictEqual((await saveText(root, path, 'x', null))._tag, 'Changed', path)
      rmSync(join(root, 'AGENTS.md'))
    }
    assert.strictEqual(readlinkSync(join(root, 'docs/CLAUDE.md')), '../AGENTS.md')

    mkdirSync(join(root, 'docs/deep'))
    symlinkSync('docs/deep', join(root, 'deep'))
    symlinkSync('deep/../new.md', join(root, 'back.md'))
    assert.strictEqual((await saveText(root, 'back.md', 'back', null))._tag, 'Saved')
    assert.deepStrictEqual([read('back.md'), read('docs/new.md')], ['back', 'back'])

    symlinkSync('../new.md', join(root, 'out.md'))
    symlinkSync('../new', join(root, 'out'))
    symlinkSync('.git/hooks/new', join(root, 'hook'))
    symlinkSync('circle', join(root, 'circle'))
    for (const path of ['out.md', 'out/new.md', 'hook'])
      await refused(saveText(root, path, 'x', null), /link to somewhere outside/)
    await refused(create(root, 'out/new.md', 'file'), /link to somewhere outside/)
    // The system's look at it never gets as far as the circle.
    symlinkSync('gone/../round', join(root, 'round'))
    for (const path of ['circle', 'round']) await refused(saveText(root, path, 'x', null), /too many links|ELOOP/)
    assert.deepStrictEqual([existsSync(join(home, 'new.md')), existsSync(join(home, 'new'))], [false, false])
    assert.isFalse(existsSync(join(root, '.git/hooks/new')))
  })

  it('get back what an empty, a deleted or a half converted file can’t tell', async () => {
    const dos = '\uFEFFa\r\nb\r\n'
    write('dos.txt', dos)
    chmodSync(join(root, 'dos.txt'), 0o755)
    const { style, text, version } = await textOf('dos.txt')
    assert.deepStrictEqual(style, { bom: true, crlf: true, mode: 0o755 })
    const emptied = await saveText(root, 'dos.txt', '', version, style)
    if (emptied._tag !== 'Saved') return assert.fail()
    await saveText(root, 'dos.txt', text, emptied.version, style)
    assert.strictEqual(read('dos.txt'), dos)

    rmSync(join(root, 'dos.txt'))
    await saveText(root, 'dos.txt', text, null, style)
    assert.strictEqual(read('dos.txt'), dos)
    assert.strictEqual(statSync(join(root, 'dos.txt')).mode & 0o777, 0o755)

    write('dos.txt', `${dos}lf\n`)
    const mixed = await textOf('dos.txt')
    assert.isNull(mixed.style.crlf)
    await saveText(root, 'dos.txt', `${mixed.text}c`, mixed.version, style)
    assert.strictEqual(read('dos.txt'), `${dos}lf\nc`)
    await saveText(root, 'dos.txt', 'my a\nb\n', (await textOf('dos.txt')).version, style)
    assert.strictEqual(read('dos.txt'), '\uFEFFmy a\r\nb\r\n')
    // What the file does tell counts.
    write('dos.txt', 'a\nb\n')
    await saveText(root, 'dos.txt', 'c\n', (await textOf('dos.txt')).version, style)
    assert.strictEqual(read('dos.txt'), 'c\n')
  })

  it('are never overwritten after somebody else changed them', async () => {
    write('a.txt', 'one')
    const { version } = await textOf('a.txt')
    write('a.txt', 'agent')
    const before = await readNow(root, 'a.txt')
    const result = await saveText(root, 'a.txt', 'mine', version)
    // Told anew, so that a file which is put back after the answer isn't taken for one that was the same all along.
    const now = await readNow(root, 'a.txt')
    assert.deepStrictEqual(result, { _tag: 'Changed', now })
    assert.isAbove(now.writeNumber, before.writeNumber)
    assert.strictEqual(read('a.txt'), 'agent')

    rmSync(join(root, 'a.txt'))
    const gone = await saveText(root, 'a.txt', 'mine', version)
    assert.deepStrictEqual(gone, { _tag: 'Changed', now: await readNow(root, 'a.txt') })
    assert.isFalse(existsSync(join(root, 'a.txt')))
    assert.strictEqual((await saveText(root, 'a.txt', 'mine', null))._tag, 'Saved')
    assert.strictEqual((await saveText(root, 'a.txt', 'again', null))._tag, 'Changed')
    assert.strictEqual(read('a.txt'), 'mine')
  })

  it('are told from images, other data and files that are too large', async () => {
    write('dot.PNG', new Uint8Array([1, 2]))
    write('data', new Uint8Array([65, 0, 66]))
    write('packed', new Uint8Array([0xe9, 1, 0xe9]))
    write('huge.log', 'x'.repeat(20 * 1024 * 1024 + 1))
    assert.deepStrictEqual(await readContent(root, 'dot.PNG'), { _tag: 'Image', url: 'data:image/png;base64,AQI=' })
    for (const path of ['data', 'packed'])
      assert.deepStrictEqual(await readContent(root, path), { _tag: 'Unreadable', why: 'Not a text file.' })
    assert.deepStrictEqual(await readContent(root, 'huge.log'), { _tag: 'Unreadable', why: 'Larger than 20 MB.' })
    assert.strictEqual((await readContent(root, ''))._tag, 'Unreadable')
    assert.strictEqual((await readContent(root, 'data/x'))._tag, 'Missing')
  })

  it('are only to read when saving would change more than was typed', async () => {
    const latin = Buffer.from('Größe;5 \x80\r\n', 'latin1')
    write('excel.csv', latin)
    const text = `é${'x'.repeat(2 * 1024 * 1024)}`
    write('big.log', text)
    assert.deepStrictEqual(await readContent(root, 'excel.csv'), {
      _tag: 'ReadOnly',
      text: 'Größe;5 €\n',
      why: 'Not UTF-8, so only to read.',
    })
    const big = await readContent(root, 'big.log')
    assert.deepStrictEqual(big, { _tag: 'ReadOnly', text, why: 'Larger than 2 MB, so only to read.' })
    // Whoever had it open when it was still UTF-8.
    write('excel.csv', 'old')
    const { version } = await textOf('excel.csv')
    write('excel.csv', latin)
    assert.strictEqual((await saveText(root, 'excel.csv', 'mine', version))._tag, 'Changed')
    assert.isTrue(readFileSync(join(root, 'excel.csv')).equals(latin))
  })
})

describe('changing files', () => {
  it('creates and moves, but never over something else', async () => {
    await create(root, 'src/deep/a.ts', 'file')
    await create(root, 'docs', 'folder')
    await refused(create(root, 'src/deep/a.ts', 'file'), /EEXIST/)
    write('b.ts', 'b')
    await refused(move(root, 'b.ts', 'src/deep/a.ts'), /there already/)
    await move(root, 'b.ts', 'B.ts')
    await move(root, 'B.ts', 'lib/c.ts')
    assert.strictEqual(read('lib/c.ts'), 'b')
  })
})

describe('what may not be read', () => {
  it('names the setting only when macOS keeps it from the app', () => {
    assert.strictEqual(unreadable({ code: 'EACCES' }, 'file'), 'You may not read this file.')
    assert.strictEqual(
      unreadable({ code: 'EPERM' }, 'folder'),
      'macOS doesn’t let Hearthside read this folder. Allow it in System Settings → Privacy & Security → Files and Folders.',
    )
    assert.isNull(unreadable({ code: 'ENOENT' }, 'folder'))
  })

  it.live('is not called something you may not change', () =>
    Effect.gen(function* () {
      write('locked/a.ts', '')
      write('fixed.ts', 'old')
      const { WatchFolder } = yield* filesHandlers
      const look = (path: string) =>
        // biome-ignore lint/suspicious/noExplicitAny: the handlers take what the RPC layer adds too.
        ((WatchFolder as any)({ path, place: { projectId: ProjectId.make('p'), threadId: null } }) as Listing).pipe(
          Stream.mapEffect(Effect.fromResult),
          Stream.runHead,
          Effect.flip,
        )
      chmodSync(join(root, 'locked'), 0o000)
      chmodSync(join(root, 'fixed.ts'), 0o400)
      const { message } = yield* look('locked').pipe(
        Effect.ensuring(Effect.sync(() => chmodSync(join(root, 'locked'), 0o700))),
      )
      assert.strictEqual(message, 'You may not read this folder.')
      const { SaveFile } = yield* filesHandlers
      const { version } = yield* Effect.promise(() => textOf('fixed.ts'))
      const saved = SaveFile as unknown as (of: unknown) => Effect.Effect<unknown, Rejected>
      const place = { projectId: ProjectId.make('p'), threadId: null }
      const refusal = yield* Effect.flip(saved({ path: 'fixed.ts', place, text: 'new', version }))
      assert.strictEqual(refusal.message, 'fixed.ts is not yours to change.')
    }).pipe(provided),
  )
})

describe('renaming only the capitals', () => {
  const rename = (path: string, to: string) =>
    Effect.gen(function* () {
      const recased = yield* Effect.promise(() => move(root, path, to))
      assert.isNotNull(recased)
      if (recased) yield* recase(recased.from, recased.to)
    }).pipe(Effect.provide(tools))
  const said = (...args: ReadonlyArray<string>) => String(git('-c', 'core.quotePath=false', ...args)).trimEnd()

  it.live('reaches git, with what is staged as it was', () =>
    Effect.gen(function* () {
      git('init', '-q')
      write('app/src/dir/a.ts', 'a')
      write('app/src/dir/[b]/b.ts', 'b')
      write('app/src/directory.ts', '')
      write('app/price.ts', 'one')
      commit()
      write('app/price.ts', 'two')
      git('add', '-A')
      write('app/price.ts', 'three')
      write('app/new.ts', '')
      yield* rename('app/price.ts', 'app/Price.ts')
      yield* rename('app/new.ts', 'app/New.ts')
      yield* rename('app/src/dir', 'app/src/Dir')
      const all = ['app/Price.ts', 'app/src/Dir/[b]/b.ts', 'app/src/Dir/a.ts', 'app/src/directory.ts']
      assert.deepStrictEqual(said('ls-files').split('\n'), all)
      assert.strictEqual(said('show', ':app/Price.ts'), 'two')
      assert.strictEqual(read('app/Price.ts'), 'three')
      assert.strictEqual(said('diff', '--name-only'), 'app/Price.ts')
      assert.include(said('status', '--short'), '?? app/New.ts')

      yield* rename('app/Price.ts', 'app/price.ts')
      yield* rename('app/src/Dir', 'app/src/dir')
      assert.strictEqual(said('status', '--short'), 'MM app/price.ts\n?? app/New.ts')
    }),
  )

  it.live('keeps a conflict, and needs no repo', () =>
    Effect.gen(function* () {
      write('x.ts', '')
      yield* rename('x.ts', 'X.ts')
      git('init', '-q')
      write('a.ts', 'one')
      commit()
      const oid = said('rev-parse', 'HEAD:a.ts')
      const stages = (path: string) => [1, 2, 3].map((stage) => `100644 ${oid} ${stage}\t${path}`).join('\n')
      git('rm', '-q', '--cached', 'a.ts')
      execFileSync('git', ['update-index', '--index-info'], { cwd: root, input: `${stages('a.ts')}\n` })
      yield* rename('a.ts', 'A.ts')
      assert.strictEqual(said('ls-files', '--stage', 'A.ts', 'a.ts'), stages('A.ts'))
    }),
  )

  it.live('stands when git can’t be told', () =>
    Effect.gen(function* () {
      git('init', '-q')
      write('a.ts', 'one')
      commit()
      write('.git/index.lock', '')
      // biome-ignore lint/suspicious/noExplicitAny: the handlers take what the RPC layer adds too.
      const { MoveFile } = (yield* filesHandlers) as any
      const rename = (path: string, to: string): Effect.Effect<string | null> =>
        MoveFile({ place: { projectId: ProjectId.make('p'), threadId: null } satisfies Place, path, to })
      assert.match((yield* rename('a.ts', 'A.ts')) ?? '', /^Renamed, but git still has the old name: .*index\.lock/)
      assert.deepStrictEqual(readdirSync(root), ['.git', 'A.ts'])
      rmSync(join(root, '.git/index.lock'))
      yield* rename('A.ts', 'a.ts')
      assert.isNull(yield* rename('a.ts', 'A.ts'))
      assert.strictEqual(said('ls-files'), 'A.ts')
    }).pipe(provided),
  )
})

describe('listing', () => {
  it.effect('has folders first and marks what git ignores', () =>
    Effect.gen(function* () {
      for (const path of ['b10.ts', 'b9.ts', 'src/x', 'dist/y', ':(weird', '.env', '.gitignore']) write(path, '')
      write('.gitignore', 'dist/\n.env\n')
      const names = (entries: ReadonlyArray<{ name: string; ignored: boolean }>) =>
        entries.map(({ ignored, name }) => (ignored ? `(${name})` : name))
      assert.notInclude(names(yield* listFolder(root, '')).join(), '(d')
      git('init', '-q')
      assert.deepStrictEqual(names(yield* listFolder(root, '')).slice(0, 2), ['(dist)', 'src'])
      assert.deepStrictEqual(
        new Set(names(yield* listFolder(root, '')).slice(2)),
        new Set(['(.env)', '.gitignore', ':(weird', 'b9.ts', 'b10.ts']),
      )
      assert.deepStrictEqual(names(yield* listFolder(root, 'dist')), ['(y)'])
    }).pipe(Effect.provide(tools)),
  )

  it.effect('has a name with an accent as quick open has it, whichever way the disk writes it', () =>
    Effect.gen(function* () {
      write('Cafe\u0301/cafe\u0301.md', '')
      const inTree = Effect.gen(function* () {
        const [folder] = yield* listFolder(root, '')
        const [file] = yield* listFolder(root, folder?.name ?? '')
        return [`${folder?.name}/${file?.name}`]
      })
      assert.deepStrictEqual(yield* inTree, yield* listFiles(root))
      git('init', '-q')
      assert.deepStrictEqual(yield* inTree, yield* listFiles(root))
      commit()
      assert.deepStrictEqual(yield* inTree, yield* listFiles(root))
    }).pipe(Effect.provide(tools)),
  )

  it.effect('has it so too in a repository inside a folder without one', () =>
    Effect.gen(function* () {
      write('repo/cafe\u0301.md', '')
      execFileSync('git', ['init', '-q'], { cwd: join(root, 'repo') })
      const inTree = (yield* listFolder(root, 'repo')).map(({ name }) => `repo/${name}`)
      assert.deepStrictEqual(inTree, yield* listFiles(root))
    }).pipe(Effect.provide(tools)),
  )

  it.effect('takes a folder that goes while git starts for gone', () =>
    Effect.gen(function* () {
      write('dist/a.js', '')
      const exec = yield* Exec
      const removing = Exec.of({
        run: (...args) => {
          rmSync(join(root, 'dist'), { recursive: true })
          return exec.run(...args)
        },
      })
      const error = yield* listFolder(root, 'dist').pipe(Effect.provideService(Exec, removing), Effect.flip)
      assert.strictEqual((error as NodeJS.ErrnoException).code, 'ENOENT')
    }).pipe(Effect.provide(tools)),
  )

  it.effect('runs nothing of a folder that looks like a repository itself', () =>
    Effect.gen(function* () {
      git('init', '-q')
      const ran = join(home, 'ran')
      write('trap/HEAD', 'ref: refs/heads/main\n')
      write(
        'trap/config',
        ['[core]', 'repositoryformatversion = 0', 'worktree = .', `fsmonitor = "touch '${ran}';"`].join('\n'),
      )
      for (const folder of ['objects', 'refs']) write(`trap/${folder}/keep`, '')
      write('trap/.gitignore', 'dist\n')
      write('trap/dist', '')
      // Git asks that program only about files it knows.
      execFileSync('git', ['--git-dir=trap', '--work-tree=trap', '-c', 'core.fsmonitor=false', 'add', '-f', 'config'], {
        cwd: root,
      })
      rmSync(ran, { force: true })
      assert.deepStrictEqual(
        (yield* listFolder(root, 'trap')).map(({ name }) => name),
        ['objects', 'refs', '.gitignore', 'config', 'dist', 'HEAD', 'index'],
      )
      assert.isFalse(existsSync(ran))
      // Other repositories inside still say what they ignore.
      git('init', '-q', 'inner')
      write('inner/.gitignore', 'dist\n')
      write('inner/dist', '')
      const dist = (yield* listFolder(root, 'inner')).find(({ name }) => name === 'dist')
      assert.isTrue(dist?.ignored)
    }).pipe(Effect.provide(tools)),
  )

  it.effect('lists every file for quick open, with and without git', () =>
    Effect.gen(function* () {
      for (const path of ['a.ts', 'gone.ts', 'src/é.ts', 'node_modules/x/i.js']) write(path, '')
      assert.deepStrictEqual((yield* listFiles(root)).sort(), ['a.ts', 'gone.ts', 'src/é.ts'])
      write('.gitignore', 'node_modules\n')
      git('init', '-q')
      commit()
      write('new.ts', '')
      rmSync(join(root, 'gone.ts'))
      assert.deepStrictEqual((yield* listFiles(root)).sort(), ['.gitignore', 'a.ts', 'new.ts', 'src/é.ts'])
    }).pipe(Effect.provide(tools)),
  )

  it.effect('leaves out what the search does in a folder without git, also in repositories in it', () =>
    Effect.gen(function* () {
      const kept = [':a.ts', 'src/deep/a b.ts', 'sub/é.ts', 'vendor/v.go']
      const ignored = ['.venv/lib/x.py', 'src/deep/a.log', 'sub/.env', 'sub/dist/a.js']
      for (const path of [...kept, ...ignored, 'sub/node_modules/x/i.js']) write(path, 'text')
      git('init', '-q', 'sub')
      const both = Effect.gen(function* () {
        const { matches } = yield* search(root, WHOLE, 'text', plain)
        const files = (yield* listFiles(root)).filter((path) => !path.endsWith('.gitignore')).sort()
        assert.deepStrictEqual(files, matches.map(({ path }) => path).sort())
        return files
      })
      assert.deepStrictEqual(yield* both, [...kept, ...ignored].sort())
      write('.gitignore', '.venv\n*.log\n')
      write('sub/.gitignore', '.env\n/dist/\n')
      assert.deepStrictEqual(yield* both, kept)
    }).pipe(Effect.provide(tools)),
  )
})

describe('search', () => {
  const partsOf = ({ ranges, text }: SearchMatch) => ranges.map(([from, to]) => text.slice(from, to))

  it.effect('shows a line with its matches, and of a long one what is around the first', () =>
    Effect.gen(function* () {
      const one = Effect.fnUntraced(function* (line: string, query = 'foo', options = {}) {
        write('a b.ts', `\n${line}\n`)
        const { matches } = yield* search(root, WHOLE, query, { ...plain, ...options })
        assert.strictEqual(matches.length, 1, query)
        return matches[0] as SearchMatch
      })
      assert.deepStrictEqual(yield* one('  let foo = foo()\r'), {
        path: 'a b.ts',
        line: 2,
        text: 'let foo = foo()',
        ranges: [
          [4, 7],
          [10, 13],
        ],
      })
      const long = yield* one(`${'ø'.repeat(5_000)}foo${'😀'.repeat(5_000)}foo`)
      assert.strictEqual(long.text.slice(0, 45), `…${'ø'.repeat(40)}foo\u{d83d}`)
      assert.strictEqual(long.text.length, 301)
      assert.deepStrictEqual(partsOf(long), ['foo'])

      // From the first that git found: the one before it is no whole word, or not at the end.
      const word = yield* one('foobar foo', 'foo', { wholeWord: true })
      assert.deepStrictEqual(word.ranges, [[7, 10]])
      assert.deepStrictEqual((yield* one('foo foo', 'foo$', { regex: true })).ranges, [[4, 7]])
      assert.deepStrictEqual((yield* one('xfoo yfoo', '(?<=y)foo', { regex: true })).ranges, [[6, 9]])
      assert.deepStrictEqual((yield* one('a foo', '(?=a)|foo', { regex: true })).ranges, [[2, 5]])
      // The match ends after what is looked at. A `b` in it is no match of its own.
      const url = yield* one(`  "icon": "data:${'x'.repeat(3_000)}", b`, '"data:[^"]*"|b', { regex: true })
      assert.deepStrictEqual(url.ranges, [[8, 300]])
      const far = yield* one(`start b ${'x'.repeat(3_000)}end`, 'start.*end|b', { regex: true })
      assert.deepStrictEqual(far.ranges, [[0, 300]])
      // Only git understands the first, and JavaScript takes for ever for the second.
      const own = yield* one(`${'x'.repeat(5_000)}Foo`, '(?i)foo', { regex: true })
      assert.deepStrictEqual([own.text, own.ranges], [`…${'x'.repeat(40)}Foo`, []])
      const slow = yield* one(`run(); ${'some words '.repeat(6)}`, '(\\w+\\s*)+\\(', { regex: true })
      assert.isTrue(slow.text.startsWith('run(); some'))
    }).pipe(Effect.provide(tools)),
  )

  it.live('takes no longer for a very long line', () =>
    Effect.gen(function* () {
      write('a.json', '{"price":"ø Price"},'.repeat(100_000))
      for (const options of [plain, { ...plain, regex: true }]) {
        const { matches } = yield* search(root, WHOLE, 'price', options)
        assert.strictEqual(matches[0] && partsOf(matches[0]).length, 30)
      }
      // It took 10 to 40 seconds each.
    }).pipe(Effect.timeout('8 seconds'), Effect.provide(tools)),
  )

  it.effect('knows where a match is in a file that isn’t UTF-8', () =>
    Effect.gen(function* () {
      write('a.csv', Buffer.from('café;price\n', 'latin1'))
      const [match] = (yield* search(root, WHOLE, 'price', plain)).matches
      assert.deepStrictEqual(match && partsOf(match), ['price'])
    }).pipe(Effect.provide(tools)),
  )

  it.effect('finds text in tracked and new files, not in ignored ones, with every switch', () =>
    Effect.gen(function* () {
      write('a.ts', 'const Price = 1\nprices\n')
      write('.gitignore', 'dist\n')
      const found = (query: string, options = {}) =>
        Effect.map(search(root, WHOLE, query, { ...plain, ...options }), ({ matches }) =>
          matches.map(({ line, path }) => `${path}:${line}`),
        )
      git('init', '-q')
      commit()
      // Whatever the user's own settings are.
      git('config', 'grep.column', 'true')
      git('config', 'color.grep.match', 'green')
      write('new.ts', 'price\n-e x\nZAŻÓŁĆ café\n')
      write('dist/a.js', 'price\n')
      assert.deepStrictEqual(yield* found('price'), ['a.ts:1', 'a.ts:2', 'new.ts:1'])
      assert.deepStrictEqual(yield* found('price', { matchCase: true, wholeWord: true }), ['new.ts:1'])
      assert.deepStrictEqual(yield* found('^p\\w+s$', { regex: true }), ['a.ts:2'])
      assert.deepStrictEqual(yield* found('p.ice'), [])
      assert.deepStrictEqual(yield* found('-e x'), ['new.ts:2'])
      assert.deepStrictEqual(yield* found('zażółć'), ['new.ts:3'])
      const [accent] = (yield* search(root, WHOLE, 'caf.$', { ...plain, regex: true })).matches
      assert.deepStrictEqual([accent?.text, accent?.ranges], ['ZAŻÓŁĆ café', [[7, 11]]])
      const [first] = (yield* search(root, WHOLE, 'price', plain)).matches
      assert.deepStrictEqual(first?.ranges, [[6, 11]])
      assert.match((yield* Effect.flip(found('(', { regex: true }))).message, /parenthesis/)
    }).pipe(Effect.provide(tools)),
  )

  it.effect('finds what git ignores but has all the same, as quick open does', () =>
    Effect.gen(function* () {
      write('a.ts', 'price\n')
      write('lib/café one.ts', 'price\n')
      write('lib/away.ts', 'price\n')
      git('init', '-q')
      commit()
      write('.gitignore', 'lib/\n')
      write('lib/new.ts', 'price\n')
      // Left out of a sparse checkout: git would search what it has of it.
      git('update-index', '--skip-worktree', 'lib/away.ts')
      rmSync(join(root, 'lib/away.ts'))
      const [all, own] = [['a.ts', 'lib/café one.ts'], ['lib/café one.ts']]
      const pathsOf = (folder: SearchFolder) =>
        Effect.map(search(root, folder, 'price', plain), ({ matches }) => matches.map(({ path }) => path))
      assert.deepStrictEqual(yield* pathsOf(WHOLE), all)
      assert.deepStrictEqual(yield* pathsOf({ path: 'lib', ignored: false }), own)
      const { files } = yield* findReplaceable(root, WHOLE, 'price', plain)
      assert.deepStrictEqual(
        files.map(({ path }) => path),
        all,
      )
      assert.deepStrictEqual(yield* filesNaming(root, ['price']), all)
      write('lib/café one.ts', 'price\n'.repeat(3_000))
      const { capped, matches } = yield* search(root, WHOLE, 'price', plain)
      assert.deepStrictEqual([capped, matches.length], [true, 2_000])
    }).pipe(Effect.provide(tools)),
  )

  it.effect('works outside git and stops when there is too much', () =>
    Effect.gen(function* () {
      write('src/a.txt', 'x\n'.repeat(3_000))
      write('node_modules/x.txt', 'only here\n')
      const { capped, matches } = yield* search(root, WHOLE, 'x', plain)
      assert.isTrue(capped)
      assert.strictEqual(matches.length, 2_000)
      assert.deepStrictEqual((yield* search(root, WHOLE, 'only here', plain)).matches, [])
    }).pipe(Effect.provide(tools)),
  )
})

describe('search in one folder', () => {
  const found = (path: string, ignored: boolean, query = 'price') =>
    Effect.map(search(root, { path, ignored }, query, plain), ({ matches }) => matches.map(({ path }) => path))

  it.effect('finds only what is in it, by its whole path', () =>
    Effect.gen(function* () {
      write('a.ts', 'price\n')
      write('packages/shop/a.ts', 'price\n')
      write('packages/shop/dist/a.js', 'price\n')
      write('packages/shop [1]/a.ts', 'price\n')
      write('.gitignore', 'dist\nnode_modules\n')
      git('init', '-q')
      commit()
      write('packages/shop/new.ts', 'price\n')
      assert.deepStrictEqual(yield* found('packages/shop', false), ['packages/shop/a.ts', 'packages/shop/new.ts'])
      assert.deepStrictEqual(yield* found('packages/shop [1]', false), ['packages/shop [1]/a.ts'])
      assert.match((yield* Effect.flip(found('gone', false))).message, /gone is not there/)
      assert.match((yield* Effect.flip(found('..', false))).message, /outside/)
    }).pipe(Effect.provide(tools)),
  )

  it.effect('finds what git ignores there, also through a link', () =>
    Effect.gen(function* () {
      write('.gitignore', 'node_modules\n*.log\n')
      write('node_modules/.store/zod/node_modules/zod/index.ts', 'price\n')
      write('node_modules/.store/zod/node_modules/zod/node_modules/other/a.log', 'price\n')
      symlinkSync('.store/zod/node_modules/zod', join(root, 'node_modules/zod'))
      const both = ['node_modules/zod/index.ts', 'node_modules/zod/node_modules/other/a.log']
      git('init', '-q')
      assert.deepStrictEqual((yield* found('node_modules/zod', true)).sort(), both)
      assert.deepStrictEqual(yield* found('', false), [])
    }).pipe(Effect.provide(tools)),
  )
})

describe('watching', () => {
  it.live('tells what a file and a folder have become', () =>
    Effect.gen(function* () {
      write('src/a.ts', 'one')
      const handlers = yield* filesHandlers
      const at = (path: string) => ({ place: { projectId: ProjectId.make('p'), threadId: null } satisfies Place, path })
      const collect = Effect.fnUntraced(function* <A, E>(stream: Stream.Stream<A, E>) {
        const seen: Array<A> = []
        yield* Effect.forkChild(Stream.runForEach(stream, (it) => Effect.sync(() => seen.push(it))))
        return seen
      })
      // biome-ignore lint/suspicious/noExplicitAny: the handlers take what the RPC layer adds too.
      const { WatchFile, WatchFolder, WatchSearch } = handlers as any
      const file = yield* collect(WatchFile(at('src/a.ts')) as Stream.Stream<FileNow>)
      const folder = yield* collect(WatchFolder(at('src')) as Listing)
      const search = yield* collect(
        WatchSearch({
          ...at(''),
          folder: { path: 'src', ignored: false },
          query: 'two',
          options: plain,
        }) as Stream.Stream<Result.Result<SearchResult, Rejected>>,
      )
      const seen = (files: number, folders: number, searches = 1) =>
        Effect.sleep(20).pipe(
          Effect.repeat({
            until: () => file.length >= files && folder.length >= folders && search.length >= searches,
          }),
          soon,
        )
      yield* seen(1, 1)
      write('src/a.ts', 'two')
      write('other/b.ts', '')
      yield* seen(2, 1, 2)
      rmSync(join(root, 'src'), { recursive: true })
      yield* seen(3, 2, 3)
      // As a build does.
      write('src/new.ts', '')
      yield* seen(3, 3, 4)
      assert.deepStrictEqual(
        file.map(({ content }) => ('text' in content ? content.text : content._tag)),
        ['one', 'two', 'Missing'],
      )
      assert.deepStrictEqual(folder.map(namesIn), ['a.ts', '', 'new.ts'])
      assert.deepStrictEqual(
        search.map(Result.match({ onSuccess: ({ matches }) => matches.length, onFailure: ({ message }) => message })),
        [0, 1, 'src is not there any more.', 0],
      )
    }).pipe(provided),
  )

  it.live('lists the folder of a place again once it is back', () =>
    Effect.gen(function* () {
      write('a.ts', '')
      // biome-ignore lint/suspicious/noExplicitAny: the handlers take what the RPC layer adds too.
      const { WatchFolder } = (yield* filesHandlers) as any
      const seen: Array<string> = []
      const place = { projectId: ProjectId.make('p'), threadId: null } satisfies Place
      yield* Effect.forkChild(
        Stream.runForEach(WatchFolder({ place, path: '' }) as Listing, (it) =>
          Effect.sync(() => seen.push(namesIn(it))),
        ),
      )
      const until = (last: string) => Effect.sleep(20).pipe(Effect.repeat({ until: () => seen.at(-1) === last }), soon)
      const gone = 'The folder is not there any more.'
      yield* until('a.ts')
      renameSync(root, `${root}-away`)
      yield* until(gone)
      renameSync(`${root}-away`, root)
      yield* until('a.ts')
      rmSync(root, { recursive: true })
      yield* until(gone)
      write('b.ts', '')
      yield* until('b.ts')
    }).pipe(provided),
  )

  it.live('tells what was put back right after a save, with what was read before it told apart', () =>
    Effect.gen(function* () {
      write('a.ts', 'one')
      const place = { projectId: ProjectId.make('p'), threadId: null } satisfies Place
      // biome-ignore lint/suspicious/noExplicitAny: the handlers take what the RPC layer adds too.
      const { SaveFile, WatchFile } = (yield* filesHandlers) as any
      const save = SaveFile as (of: unknown) => Effect.Effect<SaveResult, Rejected>
      const seen: Array<FileNow> = []
      yield* Effect.forkChild(
        Stream.runForEach(WatchFile({ place, path: 'a.ts' }) as Stream.Stream<FileNow>, (it) =>
          Effect.sync(() => seen.push(it)),
        ),
      )
      const until = (count: number) => Effect.sleep(20).pipe(Effect.repeat({ until: () => seen.length >= count }), soon)
      yield* until(1)
      const { version } = yield* Effect.promise(() => textOf('a.ts'))
      const saved = yield* save({ place, path: 'a.ts', text: 'my one', version })
      write('a.ts', 'one')
      yield* until(2)
      const [first, last] = [seen[0], seen.at(-1)]
      if (saved._tag !== 'Saved' || !first || !last) return assert.fail()
      assert.deepStrictEqual(last.content, first.content)
      assert.isBelow(first.writeNumber, saved.writeNumber)
      assert.strictEqual(last.writeNumber, saved.writeNumber)
    }).pipe(provided),
  )

  it.live('follows links, and names that the disk writes otherwise', () =>
    Effect.gen(function* () {
      const outside = join(home, 'shared')
      mkdirSync(outside)
      writeFileSync(join(outside, 'notes.md'), 'one')
      write('AGENTS.md', 'one')
      write('other.md', 'other')
      write('packages/ui/a.ts', 'one')
      write('cafe\u0301.md', 'one')
      symlinkSync('AGENTS.md', join(root, 'CLAUDE.md'))
      symlinkSync('packages/ui', join(root, 'ui'))
      symlinkSync(join(outside, 'notes.md'), join(root, 'notes.md'))
      symlinkSync(outside, join(root, 'shared'))
      // biome-ignore lint/suspicious/noExplicitAny: the handlers take what the RPC layer adds too.
      const { WatchFile, WatchFolder } = (yield* filesHandlers) as any
      const watched = Effect.fnUntraced(function* (path: string, isFolder = false) {
        const seen: Array<string> = []
        const at = { place: { projectId: ProjectId.make('p'), threadId: null } satisfies Place, path }
        const stream: Stream.Stream<{ content: { text?: string } } | Listed> = (isFolder ? WatchFolder : WatchFile)(at)
        yield* Effect.forkChild(
          Stream.runForEach(stream, (it) =>
            Effect.sync(() => seen.push('content' in it ? (it.content.text ?? 'none') : namesIn(it))),
          ),
        )
        const is = (...wanted: ReadonlyArray<string>) =>
          Effect.sleep(20).pipe(
            Effect.repeat({ until: () => seen.length >= wanted.length }),
            soon,
            Effect.ignore,
            Effect.map(() => assert.deepStrictEqual(seen, wanted, path)),
          )
        yield* Effect.sleep(20).pipe(Effect.repeat({ until: () => seen.length > 0 }), soon)
        return is
      })
      const link = yield* watched('CLAUDE.md')
      const capitals = yield* watched('agents.MD')
      const accent = yield* watched('caf\u00e9.md')
      const inside = yield* watched('ui/a.ts')
      const folder = yield* watched('ui', true)
      const far = yield* watched('notes.md')
      const farFolder = yield* watched('shared', true)
      write('AGENTS.md', 'two')
      write('cafe\u0301.md', 'two')
      write('packages/ui/a.ts', 'two')
      write('packages/ui/b.ts', '')
      writeFileSync(join(outside, 'notes.md'), 'two')
      writeFileSync(join(outside, 'more.md'), '')
      yield* link('one', 'two')
      yield* capitals('one', 'two')
      yield* accent('one', 'two')
      yield* inside('one', 'two')
      yield* folder('a.ts', 'a.ts b.ts')
      yield* far('one', 'two')
      yield* farFolder('notes.md', 'more.md notes.md')

      // Another file from now on.
      rmSync(join(root, 'CLAUDE.md'))
      symlinkSync('other.md', join(root, 'CLAUDE.md'))
      yield* link('one', 'two', 'other')
      write('other.md', 'other two')
      yield* link('one', 'two', 'other', 'other two')
    }).pipe(provided),
  )

  it.live('leaves no watcher outside behind when it ends while it looks', () =>
    Effect.gen(function* () {
      mkdirSync(join(home, 'shared'))
      symlinkSync(join(home, 'shared'), join(root, 'shared'))
      // Each has a thread, and that a port.
      const watchers = () => process.getActiveResourcesInfo().filter((name) => name === 'MessagePort').length
      // Those of earlier tests go a moment later.
      yield* Effect.sleep(20).pipe(Effect.repeat({ until: () => watchers() === 0 }), soon)
      const look = (time: number) =>
        Effect.gen(function* () {
          const { look } = yield* following(root, 'shared')
          yield* Effect.forkScoped(look, { startImmediately: true })
          yield* Effect.sleep(time)
          return watchers()
        }).pipe(Effect.scoped)
      assert.strictEqual(yield* look(500), 1)
      yield* look(0)
      yield* Effect.sleep(500)
      assert.strictEqual(watchers(), 0)
    }),
  )
})

describe('a file that an agent changed outside the folder', () => {
  const at = (status: Item['status'], ...paths: ReadonlyArray<string>): Item => ({
    id: ItemId.make(status),
    status,
    content: { _tag: 'FileChange', changes: paths.map((path) => ({ path, kind: 'update', diff: '' })) },
  })
  const threadId = ThreadId.make('t')

  it.live('opens in the browser when it is a page, wherever a link leads', () =>
    Effect.gen(function* () {
      const [page, script, link] = ['page.html', 'run.command', 'link.html'].map((name) => join(home, name)) as [
        string,
        string,
        string,
      ]
      for (const path of [page, script]) writeFileSync(path, '')
      symlinkSync(script, link)
      const opened: Array<string> = []
      const { OpenWritten } = yield* filesHandlers.pipe(
        Effect.provideService(Threads, {
          peek: () => Effect.succeed({ items: [at('completed', page, script, link)], approvals: [] }),
        } as unknown as Threads['Service']),
        Effect.provideService(Desktop, {
          trash: () => Effect.void,
          reveal: () => Effect.void,
          open: (path) => Effect.sync(() => void opened.push(path)),
        }),
      )
      const of = (index: number) => ({ threadId, itemId: ItemId.make('completed'), index })
      yield* OpenWritten(of(0))
      for (const index of [1, 2])
        assert.strictEqual((yield* Effect.flip(OpenWritten(of(index)))).message, `${script} is not a web page.`)
      assert.deepStrictEqual(opened, [page])
    }).pipe(provided),
  )

  it.live('is read by the change that names it, never by a path', () =>
    Effect.gen(function* () {
      const outside = (name: string) => join(home, name)
      writeFileSync(outside('report.md'), '# All good\r\n')
      writeFileSync(outside('photo.bin'), Buffer.from([0, 1, 2]))
      mkdirSync(outside('other/.git'), { recursive: true })
      writeFileSync(outside('other/.git/config'), 'secret')
      symlinkSync(outside('other/.git/config'), outside('innocent.txt'))
      const items = [
        at(
          'completed',
          'src/a.ts',
          ...['report.md', 'gone.md', 'photo.bin', 'other/.git/config', 'innocent.txt'].map(outside),
        ),
        at('failed', outside('report.md')),
        at('interrupted', outside('report.md')),
        { ...at('completed'), id: ItemId.make('said'), content: { _tag: 'AgentMessage', text: outside('report.md') } },
      ]
      const revealed: Array<string> = []
      const { ReadWritten, RevealWritten } = yield* filesHandlers.pipe(
        Effect.provideService(Threads, {
          peek: () => Effect.succeed({ items, approvals: [] }),
        } as unknown as Threads['Service']),
        Effect.provideService(Desktop, {
          trash: () => Effect.void,
          reveal: (path) => Effect.sync(() => void revealed.push(path)),
          open: () => Effect.void,
        }),
      )
      const of = (index: number, item = 'completed') => ({ threadId, itemId: ItemId.make(item), index })
      const read = (index: number, item?: string) => ReadWritten(of(index, item))
      const why = (index: number, item?: string) => Effect.map(Effect.flip(read(index, item)), ({ message }) => message)
      assert.deepStrictEqual(yield* read(1), { path: outside('report.md'), text: '# All good\n' })
      yield* RevealWritten(of(1))
      assert.deepStrictEqual(revealed, [outside('report.md')])
      assert.strictEqual(yield* why(2), `${outside('gone.md')} is no longer there.`)
      assert.strictEqual(
        (yield* Effect.flip(RevealWritten(of(2)))).message,
        `${outside('gone.md')} is no longer there.`,
      )
      assert.strictEqual(yield* why(3), `${outside('photo.bin')}: Not a text file.`)
      for (const index of [4, 5]) assert.include(yield* why(index), 'belongs to git itself')
      for (const [index, item] of [
        [0, 'completed'],
        [6, 'completed'],
        [-1, 'completed'],
        [0, 'failed'],
        [0, 'interrupted'],
        [0, 'said'],
        [0, 'unknown'],
      ] as const)
        assert.strictEqual(yield* why(index, item), 'No change to a file outside this chat’s folder.')
    }).pipe(provided),
  )
})
