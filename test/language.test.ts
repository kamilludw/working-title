import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, assert, beforeEach, describe, it, vi } from '@effect/vitest'
import { Deferred, Effect, Fiber, Layer, Option, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { Exec } from '../src/backend/Exec.ts'
import { replaceIn } from '../src/backend/files/replace.ts'
import { Watcher } from '../src/backend/files/Watcher.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { bestOf } from '../src/backend/language/completions.ts'
import { connect } from '../src/backend/language/connection.ts'
import { applyEdits, languageHandlers } from '../src/backend/language/handlers.ts'
import { findServers, installedServers, toolFolders } from '../src/backend/language/known.ts'
import * as protocol from '../src/backend/language/protocol.ts'
import { isExportedAs, isGoPrivate, isLocal, nameAt, spread } from '../src/backend/language/uses.ts'
import { globToRegExp } from '../src/backend/language/watched.ts'
import { Threads } from '../src/backend/Threads.ts'
import { markAsFork } from '../src/backend/worktrees/head.ts'
import { type Place, ProjectId } from '../src/shared/domain.ts'
import { applyChanges, changedLines, linesWith, toChanges } from '../src/shared/edits.ts'
import { isPackage } from '../src/shared/paths.ts'
import { inverseOf } from '../src/shared/replace.ts'
import type { DocumentState, Edit } from '../src/shared/rpc/language.ts'
import { installLanguageServer } from './languageServer.ts'

let home: string
let root: string
const write = (path: string, text: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), text)
}
const read = (path: string) => readFileSync(join(root, path), 'utf8')
const script = (file: string, body: string) => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `#!/bin/sh\n${body}\n`)
  chmodSync(file, 0o755)
}
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'language-')))
  root = join(home, 'shop')
  mkdirSync(root)
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

const at = (line: number, character: number) => ({ line, character })
const edit = (line: number, from: number, to: number, text: string): Edit => ({
  range: { start: at(line, from), end: at(line, to) },
  text,
})
const until = async <A>(look: () => A | null | undefined | false, seen = () => ''): Promise<A> => {
  for (const end = Date.now() + 30_000; Date.now() < end; await sleep(20)) {
    const found = look()
    if (found) return found
  }
  return assert.fail(`${look} never came. ${seen()}`)
}

describe('edits', () => {
  it('become changes in order, and tell which lines are different', () => {
    const text = 'const a = 1\r\n\r\n  use(a, a)\r\n'
    const changes = toChanges(text, [edit(2, 9, 10, 'total'), edit(0, 6, 7, 'total'), edit(2, 6, 7, 'total')])
    assert.ok(changes)
    const after = applyChanges(text, changes)
    assert.strictEqual(after, 'const total = 1\r\n\r\n  use(total, total)\r\n')
    assert.deepStrictEqual(changedLines('a.ts', after, changes), [
      { path: 'a.ts', line: 1, text: 'const total = 1', ranges: [[6, 11]] },
      {
        path: 'a.ts',
        line: 3,
        text: 'use(total, total)',
        ranges: [
          [4, 9],
          [11, 16],
        ],
      },
    ])
  })
  it('stay in the text, keep the order of insertions, and may not overlap', () => {
    const inserted = toChanges('ab', [edit(0, 1, 1, 'x'), edit(0, 1, 1, 'y'), edit(9, 0, 0, '!')])
    assert.strictEqual(applyChanges('ab', inserted ?? []), 'axyb!')
    assert.strictEqual(toChanges('abc', [edit(0, 0, 2, ''), edit(0, 1, 3, '')]), null)
  })
  it('of long lines show what is around them', () => {
    const [line] = linesWith('a.ts', `${'x'.repeat(1_000)}here`, [{ from: 1_000, to: 1_004 }])
    assert.strictEqual(line?.text, `…${'x'.repeat(40)}here`)
    assert.deepStrictEqual(line?.ranges, [[41, 45]])
  })
})

describe('connection', () => {
  const pair = () => {
    const [output, input] = [new PassThrough(), new PassThrough()]
    const told: Array<unknown> = []
    const connection = connect(output, input, {
      notification: (method, params) => told.push([method, params]),
      request: (method) => (method === 'known' ? null : undefined),
      broken: (why) => told.push(why),
    })
    const frame = (message: object) => {
      const body = Buffer.from(JSON.stringify(message))
      return Buffer.concat([
        Buffer.from(`Content-Type: x; charset=utf-8\r\nContent-Length: ${body.length}\r\n\r\n`),
        body,
      ])
    }
    return { connection, output, input, told, frame }
  }
  it('reads messages however they are cut', async () => {
    const { frame, output, told } = pair()
    const bytes = Buffer.concat([frame({ method: 'a', params: 'é€😀' }), frame({ method: 'b', params: 2 })])
    for (const byte of bytes) output.write(Buffer.from([byte]))
    output.write(bytes)
    await until(() => told.length === 4)
    assert.deepStrictEqual(told.slice(2), [
      ['a', 'é€😀'],
      ['b', 2],
    ])
  })
  it('answers, fails and cancels', async () => {
    const { connection, frame, input, output } = pair()
    const [good, bad, dropped] = [connection.request('x', 1), connection.request('y', 2), connection.request('z', 3)]
    const failure = (work: Promise<unknown>) =>
      work.then(
        () => 'none',
        (error) => error.message,
      )
    const failures = Promise.all([failure(bad.answer), failure(dropped.answer)])
    dropped.cancel('late')
    output.write(frame({ id: 1, result: 'yes' }))
    output.write(frame({ id: 2, error: { code: 1, message: 'no' } }))
    output.write(frame({ id: 'theirs', method: 'known' }))
    output.write(frame({ id: 'other', method: 'unknown' }))
    assert.strictEqual(await good.answer, 'yes')
    assert.deepStrictEqual(await failures, ['no', 'late'])
    const sent = await until(() => {
      const all = String(input.read() ?? '')
      return all.includes('"other"') && all
    })
    assert.include(sent, '"method":"$/cancelRequest","params":{"id":3}')
    assert.include(sent, '{"jsonrpc":"2.0","id":"theirs","result":null}')
    assert.include(sent, '-32601')
    connection.end('gone')
    assert.strictEqual(await failure(connection.request('late', 0).answer), 'gone')
  })
  it('says when the other side speaks something else', async () => {
    const { output, told } = pair()
    output.write('Usage: something\r\n\r\n')
    await until(() => told.length === 1)
    assert.match(String(told[0]), /language server/)
  })
})

describe('protocol', () => {
  it('patterns match whole paths, dots included', () => {
    const cases: ReadonlyArray<readonly [string, string, boolean]> = [
      ['**/*', '.config/a.ts', true],
      ['**/*.go', 'a.go', true],
      ['**/*.go', 'x/a.gox', false],
      ['*.ts', 'x/a.ts', false],
      ['**/{biome,.biome}.{json,jsonc}', 'web/biome.jsonc', true],
      ['/r (1)/**/*.[jt]s', '/r (1)/x/a.js', true],
      ['a?.ts', 'ab.ts', true],
      ['a,b.ts', 'a,b.ts', true],
    ]
    for (const [glob, path, expected] of cases) assert.strictEqual(globToRegExp(glob).test(path), expected, glob)
  })
  it('reads hovers of every shape', () => {
    assert.strictEqual(
      protocol.readHover({ contents: [{ language: 'ts', value: 'a: 1' }, 'text'] }),
      '```ts\na: 1\n```\n\ntext',
    )
    assert.strictEqual(protocol.readHover({ contents: { kind: 'plaintext', value: 'a *b*' } }), 'a \\*b\\*')
    assert.strictEqual(protocol.readHover(null), '')
    assert.strictEqual(protocol.readHover({ contents: 3 }), '')
  })
  it('reads what a call is about as plain text', () => {
    const documentation = { kind: 'plaintext', value: 'Of a_b *now*.' }
    const signatures = [{ label: 'f()', documentation }]
    assert.strictEqual(protocol.readSignature({ signatures })?.documentation, 'Of a_b *now*.')
  })
  it('reads edits of both shapes, and refuses files that move', () => {
    const uri = protocol.uriOf('/shop/a [b].ts')
    const newText = { range: edit(0, 0, 1, '').range, newText: 'x' }
    const expected = [{ path: 'a [b].ts', edits: [edit(0, 0, 1, 'x')] }]
    assert.deepStrictEqual(protocol.readWorkspaceEdit('/shop', { changes: { [uri]: [newText] } }), expected)
    const documentChanges = [{ textDocument: { uri, version: null }, edits: [{ ...newText, annotationId: 'a' }] }]
    assert.deepStrictEqual(protocol.readWorkspaceEdit('/shop', { documentChanges }), expected)
    const moving = { documentChanges: [{ kind: 'rename', oldUri: uri, newUri: uri }] }
    assert.strictEqual(protocol.readWorkspaceEdit('/shop', moving), null)
  })
  it('says where things are, absolute when outside', () => {
    assert.strictEqual(protocol.pathOf('/shop', 'file:///shop/node_modules/%40a/b.ts'), 'node_modules/@a/b.ts')
    assert.strictEqual(protocol.pathOf('/shop', 'file:///shopping/b.ts'), '/shopping/b.ts')
    assert.strictEqual(protocol.pathOf('/shop', 'jdt://x'), null)
  })
  it('keeps the completions that fit what is typed', () => {
    const items = ['total', 'price', 'usePrice', 'pr1'].map((label) => ({ item: { label } }))
    assert.deepStrictEqual(
      bestOf(items, '  a.pr').best.map(({ item }) => item.label),
      ['pr1', 'price', 'usePrice'],
    )
    const many = Array.from({ length: 400 }, (_, index) => ({ item: { label: `a${index}` } }))
    assert.isTrue(bestOf(many, '').cut)
  })
})

const place: Place = { projectId: ProjectId.make('p'), threadId: null }
const services = (path = '/usr/bin:/bin') =>
  Layer.mergeAll(
    Exec.layer.pipe(Layer.provideMerge(Layer.succeed(LoginEnv, Effect.succeed({ ...process.env, PATH: path } as Env)))),
    Watcher.layer,
    Layer.effect(
      Threads,
      Effect.sync(() => ({ folderOf: () => Effect.succeed(root) }) as unknown as Threads['Service']),
    ),
  )

describe('finding servers', () => {
  const names = (path: string, PATH?: string) =>
    Effect.map(
      findServers(root, path, () => false),
      (found) => found.map(({ file }) => file.replace(home, '~')),
    ).pipe(Effect.provide(services(PATH)))
  it.effect('nearest first, then the user’s own, and only a TypeScript that is one', () =>
    Effect.gen(function* () {
      const own = join(home, 'bin')
      const path = [own, '/usr/bin', '/bin'].join(delimiter)
      script(join(own, 'typescript-language-server'), '')
      script(join(own, 'biome'), '')
      script(join(own, 'gopls'), '')
      script(join(root, 'node_modules/.bin/tsc'), 'echo Version 5.9.3')
      assert.deepStrictEqual(yield* names('packages/web/a.ts', path), ['~/bin/typescript-language-server'])
      script(join(root, 'packages/web/node_modules/.bin/tsc'), 'echo Version 7.1.2')
      script(join(root, 'node_modules/.bin/biome'), '')
      assert.deepStrictEqual(yield* names('packages/web/a.ts', path), [
        '~/shop/packages/web/node_modules/.bin/tsc',
        '~/shop/node_modules/.bin/biome',
      ])
      assert.deepStrictEqual(yield* names('main.go', path), ['~/bin/gopls'])
      assert.deepStrictEqual(yield* names('main.go'), [])
      assert.deepStrictEqual(yield* names('README.md', path), [])
    }),
  )
  it.effect('no rust-analyzer that is only rustup’s word for one, which must not install it either', () =>
    Effect.gen(function* () {
      const path = [join(home, 'bin'), '/usr/bin', '/bin'].join(delimiter)
      const answer = (line: string) => script(join(home, 'bin/rust-analyzer'), line)
      answer('echo "error: Unknown binary \'rust-analyzer\' in official toolchain" >&2; exit 1')
      assert.deepStrictEqual(yield* names('main.rs', path), [])
      answer('[ "$RUSTUP_AUTO_INSTALL" = 0 ] && echo rust-analyzer 1.95.0')
      assert.deepStrictEqual(yield* names('main.rs', path), ['~/bin/rust-analyzer'])
    }),
  )
  it('looks no further up than the folder', async () => {
    assert.deepStrictEqual(await toolFolders('/code/shop', 'web/src/a.ts'), [
      '/code/shop/web/src/node_modules/.bin',
      '/code/shop/web/node_modules/.bin',
      '/code/shop/node_modules/.bin',
    ])
    assert.deepStrictEqual(await toolFolders('/code/shop', 'api/a.py'), [
      '/code/shop/api/node_modules/.bin',
      '/code/shop/api/.venv/bin',
      '/code/shop/api/venv/bin',
      '/code/shop/node_modules/.bin',
      '/code/shop/.venv/bin',
      '/code/shop/venv/bin',
    ])
  })
  it.effect('up to the top of the repo that the folder is in, but not of one at home', () =>
    Effect.gen(function* () {
      script(join(home, 'code/node_modules/.bin/biome'), '')
      root = join(home, 'code/packages/web')
      write('a.ts', '')
      assert.deepStrictEqual(yield* names('a.ts'), [])
      mkdirSync(join(home, 'code/.git'))
      assert.deepStrictEqual(yield* names('a.ts'), ['~/code/node_modules/.bin/biome'])
      vi.stubEnv('HOME', join(home, 'code'))
      assert.deepStrictEqual(yield* names('a.ts'), [])
      vi.unstubAllEnvs()
      // As a submodule has it.
      write('.git', 'gitdir: ../../.git/modules/web')
      assert.deepStrictEqual(yield* names('a.ts'), [])
    }).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs()))),
  )
  it.effect('of a virtual environment only for Python, before the user’s own', () =>
    Effect.gen(function* () {
      const path = [join(home, 'bin'), '/usr/bin', '/bin'].join(delimiter)
      script(join(home, 'bin/ruff'), '')
      script(join(root, '.venv/bin/ruff'), '')
      script(join(root, '.venv/bin/pyright-langserver'), '')
      script(join(root, '.venv/bin/biome'), '')
      assert.deepStrictEqual(yield* names('api/a.py', path), [
        '~/shop/.venv/bin/pyright-langserver',
        '~/shop/.venv/bin/ruff',
      ])
      assert.deepStrictEqual(yield* names('api/a.ts', path), [])
    }),
  )
  it.effect('in Health only on the PATH, not in a virtual environment at home', () =>
    Effect.gen(function* () {
      vi.stubEnv('HOME', home)
      script(join(home, '.venv/bin/ruff'), '')
      const python = Effect.map(installedServers(), (all) => all.find(({ name }) => name === 'Python')?.server)
      assert.isNull(yield* python.pipe(Effect.provide(services())))
      const path = [join(home, '.venv/bin'), '/usr/bin', '/bin'].join(delimiter)
      assert.strictEqual(yield* python.pipe(Effect.provide(services(path))), 'Ruff')
    }).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs()))),
  )
})

it('installed packages are told from the project’s code', () => {
  for (const path of ['node_modules/a/i.js', '/w/web/node_modules/a/i.js', '.venv/lib/python3.13/site-packages/x.py'])
    assert.isTrue(isPackage(path), path)
  for (const path of ['src/a.ts', 'site-packages.md', 'src/node_modules.ts']) assert.isFalse(isPackage(path), path)
})

describe('uses of a name', () => {
  /** `|` is where the name starts. */
  const marked = (text: string) => {
    const before = text.slice(0, text.indexOf('|')).split('\n')
    return { text: text.replace('|', ''), position: at(before.length - 1, before.at(-1)?.length ?? 0) }
  }
  it('stay in a Go package without a capital, but for its own name', () => {
    for (const [code, expected] of [
      ['func |add() {}', true],
      ['func |Add() {}', false],
      ['package |money // sums', false],
      ['package |main', true],
    ] as const) {
      const { position, text } = marked(code)
      assert.strictEqual(isGoPrivate(text, position), expected, code)
    }
  })
  it('are of a whole name', () => {
    assert.strictEqual(nameAt('a\nconst $größe1 = 2', at(1, 9)), '$größe1')
    assert.strictEqual(nameAt('a b', at(0, 1)), 'a')
    assert.strictEqual(nameAt('( )', at(0, 1)), '')
    assert.strictEqual(nameAt('a', at(7, 1)), '')
  })
  it('stay in the file only when that is certain', () => {
    const local = ['  const |a = 1', '  let |a', 'for (const |a of b) {}', 'export const f = (|a) => 1']
    local.push('function f(b: string, |a: string) {}', 'function f(...|a) {}')
    const others = [
      'const |a = 1',
      '  const { |a } = b',
      'interface A { |a: string }',
      '  |a: string',
      'export class |A {}',
    ]
    others.push(
      'f({ x }, { |a }) {}',
      'constructor(private |a: A) {}',
      'enum A { b = (1), |c }',
      '  export const |a = 1',
    )
    others.push('declare global {\n  const |a: string\n}', 'type A = {\n  b: (c: string) => void, |a: string }')
    for (const code of local) assert.isTrue(isLocal(marked(code).text, marked(code).position), code)
    for (const code of others) assert.isFalse(isLocal(marked(code).text, marked(code).position), code)
  })
  it('may go by another name elsewhere', () => {
    const renamed = ['export default |a', 'export default async function |a() {}', 'export { b, |a as c }']
    renamed.push('export type {\n  b,\n  |a as default,\n}', "export { |a as b } from './a'")
    const same = ['export const |a = 1', "import { |a as b } from './a'", 'export { |a, b as c }', 'x as |a', '|a as b']
    same.push('export { b }\nconst c = |a as string')
    const check = (code: string) => isExportedAs(marked(code).text.split('\n'), marked(code).position)
    for (const code of renamed) assert.isTrue(check(code), code)
    for (const code of same) assert.isFalse(check(code), code)
  })
  it('are opened in every folder before the rest, up to a limit', () => {
    const files = ['a/1.ts', 'a/2.ts', 'b/1.ts', 'c.ts']
    assert.deepStrictEqual(spread(files, 3), { files: ['a/1.ts', 'b/1.ts', 'c.ts'], cut: true })
    assert.deepStrictEqual(spread(files), { files: ['a/1.ts', 'b/1.ts', 'c.ts', 'a/2.ts'], cut: false })
  })
})

describe('changing files', () => {
  it('changes all or none, keeping line endings', async () => {
    write('a.ts', 'one\r\none\r\n')
    write('b.ts', 'one\n')
    const files = (path: string) => [
      { path: 'a.ts', edits: [edit(1, 0, 3, 'two\nand')] },
      { path, edits: [edit(0, 0, 3, 'two')] },
    ]
    const later = Date.now() + 1_000
    const refused = (work: Promise<unknown>) =>
      work.then(
        () => assert.fail('was not refused'),
        (error) => String(error.message),
      )
    // Changed after the server was asked.
    assert.match(await refused(applyEdits(root, files('b.ts'), Date.now() - 1_000)), /just changed/)
    assert.match(await refused(applyEdits(root, files('../b.ts'), later)), /outside/)
    assert.strictEqual(read('a.ts'), 'one\r\none\r\n')
    // Unless the others are to be changed without it.
    utimesSync(join(root, 'a.ts'), 1, 1)
    writeFileSync(join(root, 'old.ts'), Buffer.from('one // café\n', 'latin1'))
    const all = [...files('gone.ts'), ...['b.ts', 'old.ts'].flatMap((path) => files(path).slice(1))]
    const some = await applyEdits(root, all, Date.now() - 1_000, true)
    assert.deepStrictEqual(
      some.applied.map(({ path }) => path),
      ['a.ts'],
    )
    assert.sameDeepMembers(
      [...some.refused],
      [
        { path: 'gone.ts', why: 'gone.ts is not there any more.' },
        { path: 'b.ts', why: 'b.ts has just changed, so it was left as it is.' },
        { path: 'old.ts', why: 'old.ts: Not UTF-8, so only to read.' },
      ],
    )
    write('a.ts', 'one\r\none\r\n')
    const { applied } = await applyEdits(root, files('b.ts'), later)
    assert.strictEqual(read('a.ts'), 'one\r\ntwo\r\nand\r\n')
    assert.strictEqual(read('b.ts'), 'two\n')
    assert.deepStrictEqual(
      applied.flatMap(({ lines }) => lines.map(({ line, path }) => `${path}:${line}`)),
      ['a.ts:2', 'b.ts:1'],
    )
    // Enough to go back, as Replace in files does.
    const back = applied.map(({ changes, olds, path, version }) => ({
      path,
      version,
      changes: inverseOf(changes, olds),
    }))
    write('b.ts', 'three\n')
    const { refused: left } = await replaceIn(root, back, String)
    assert.deepStrictEqual(
      left.map(({ path }) => path),
      ['b.ts'],
    )
    assert.strictEqual(read('a.ts'), 'one\r\none\r\n')
    assert.strictEqual(read('b.ts'), 'three\n')
  })

  it('say which file is only to read, and change none', async () => {
    write('a.ts', 'one\n')
    writeFileSync(join(root, 'old.ts'), Buffer.from('one // café\n', 'latin1'))
    const files = ['a.ts', 'old.ts'].map((path) => ({ path, edits: [edit(0, 0, 3, 'two')] }))
    const later = Date.now() + 1_000
    const why = await applyEdits(root, files, later).then(
      () => assert.fail(),
      (error: Error) => error.message,
    )
    assert.strictEqual(why, 'old.ts: Not UTF-8, so only to read.')
    assert.strictEqual(read('a.ts'), 'one\n')
  })

  it('stay out of all files when one can’t be written', async () => {
    const files = ['a.ts', 'b.ts', 'c.ts'].map((path) => ({ path, edits: [edit(0, 0, 3, 'two')] }))
    const olds = ['\uFEFFone\r\none\r\n', 'one\n', 'one']
    for (const [at, { path }] of files.entries()) write(path, olds[at] ?? '')
    const whyNot = (all: typeof files) =>
      applyEdits(root, all, Date.now() + 10_000).then(
        () => assert.fail(),
        (error: Error) => error.message,
      )
    chmodSync(join(root, 'b.ts'), 0o444)
    assert.strictEqual(await whyNot(files), 'b.ts is not yours to change.')
    assert.deepStrictEqual(
      files.map(({ path }) => read(path)),
      olds,
    )

    chmodSync(join(root, 'b.ts'), 0o644)
    // By its other name it has changed by the time that its turn comes.
    symlinkSync('a.ts', join(root, 'link.ts'))
    const twice = [...files, ...files.slice(0, 1).map(({ edits }) => ({ path: 'link.ts', edits }))]
    assert.strictEqual(await whyNot(twice), 'link.ts has just changed, so it was left as it is.')
    assert.deepStrictEqual(
      files.map(({ path }) => read(path)),
      olds,
    )
  })
})

describe('language servers', () => {
  type Handlers = Effect.Success<typeof languageHandlers>
  /** Opens a file with a text. `now` is what is known of it. */
  const opened = Effect.fnUntraced(function* (handlers: Handlers, path: string, text: string) {
    const seen: { now: DocumentState | null } = { now: null }
    const fiber = yield* handlers.OpenDocument({ place, path }).pipe(
      Stream.runForEach((state) => Effect.sync(() => (seen.now = state))),
      Effect.forkScoped,
    )
    yield* Effect.promise(() => until(() => seen.now))
    yield* handlers.SyncDocument({ place, path, text })
    return {
      close: Fiber.interrupt(fiber),
      state: () => seen.now?.servers?.map(({ state }) => state._tag).join() ?? 'none may run',
      problems: () =>
        seen.now?.problems.flatMap(({ items, version }) => items.map((item) => `${version} ${item.message}`)),
      until: (look: (state: DocumentState) => boolean) =>
        Effect.promise(() =>
          until(
            () => seen.now && look(seen.now) && seen.now,
            () => `${look} is not so for ${JSON.stringify(seen.now)}`,
          ),
        ),
    }
  })
  const isReady = ({ servers }: DocumentState) =>
    servers !== null && servers.length > 0 && servers.every(({ state }) => state._tag === 'Ready')
  const isOff = ({ servers }: DocumentState) => servers === null
  const live = (
    test: (handlers: Handlers) => Effect.Effect<void, unknown, import('effect').Scope.Scope>,
    path?: string,
  ) => Effect.flatMap(languageHandlers, test).pipe(Effect.scoped, Effect.provide(services(path)), Effect.orDie)
  const isAlive = (pid: number) => {
    try {
      return process.kill(pid, 0)
    } catch {
      return false
    }
  }

  it.live('are told of only once they were looked for', () => {
    installLanguageServer(root)
    write('a.ts', 'on disk\n')
    return live((handlers) =>
      Effect.gen(function* () {
        const first = yield* Stream.runHead(handlers.OpenDocument({ place, path: 'a.ts' }))
        assert.deepStrictEqual(
          Option.getOrThrow(first).servers?.map(({ name }) => name),
          ['TypeScript'],
        )
      }),
    )
  })

  it.live('start with a file, follow its text and the disk, and end with the scope', () => {
    const told = installLanguageServer(root)
    write('a.ts', 'on disk\n')
    return Effect.gen(function* () {
      yield* live((handlers) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(told(), [])
          const a = yield* opened(handlers, 'a.ts', 'one BAD\n')
          yield* a.until(({ problems }) => problems.length > 0)
          assert.deepStrictEqual(a.problems(), ['1 BAD is not good'])
          assert.strictEqual(yield* handlers.SyncDocument({ place, path: 'a.ts', text: 'one\n' }), 2)
          assert.strictEqual(yield* handlers.SyncDocument({ place, path: 'a.ts', text: 'one\n' }), 2)
          assert.strictEqual(yield* handlers.SyncDocument({ place, path: 'a.ts', text: 'MEH\n' }), 3)
          yield* a.until(({ problems }) => problems.some(({ version }) => version === 3))
          assert.deepStrictEqual(a.problems(), ['3 MEH is not good'])
          const texts = told().filter(({ method }) => /did(Open|Change)$/.test(method))
          assert.deepStrictEqual(
            texts.map(({ params }) => params.textDocument.version),
            [1, 2, 3],
          )

          yield* Effect.promise(() => until(() => told().some(({ method }) => method === 'initialized')))
          write('b.ts', 'def b\n')
          write('b.md', 'no\n')
          const changes = yield* Effect.promise(() =>
            until(() => told().find(({ method }) => method === 'workspace/didChangeWatchedFiles')?.params.changes),
          )
          assert.isTrue(changes.every(({ uri }: { uri: string }) => uri.endsWith('/b.ts')))
        }),
      )
      const [first] = told()
      assert.ok(first)
      assert.include(
        told().map(({ method }) => method),
        'shutdown',
      )
      assert.isFalse(isAlive(first.pid))
    })
  })

  it.live('are spoken to only once their folder is watched, or they would never hear of a file made before', () => {
    const told = installLanguageServer(root)
    write('a.ts', '')
    return Effect.gen(function* () {
      const watched = yield* Deferred.make<void>()
      const { changes } = yield* Watcher
      const late = Watcher.of({ changes: (folder) => Effect.andThen(Deferred.await(watched), changes(folder)) })
      const handlers = yield* Effect.provideService(languageHandlers, Watcher, late)
      const file = yield* opened(handlers, 'a.ts', '')
      yield* Effect.sleep('1 second')
      assert.deepStrictEqual([file.state(), told()], ['Starting', []])
      yield* Deferred.succeed(watched, undefined)
      yield* file.until(isReady)
    }).pipe(Effect.scoped, Effect.provide(services()), Effect.orDie)
  })

  it.live('never start for a stranger’s code', () =>
    live((handlers) =>
      Effect.gen(function* () {
        const toldFork = installLanguageServer(root)
        write('a.ts', '')
        write('.git', `gitdir: ${home}\n`)
        writeFileSync(join(home, 'commondir'), '../..\n')
        yield* Effect.promise(() => markAsFork(root))
        const fork = yield* opened(handlers, 'a.ts', 'BAD\n')
        root = join(home, 'own', 'shop')
        installLanguageServer(root)
        write('a.ts', '')
        const own = yield* opened(handlers, 'a.ts', 'BAD\n')
        yield* own.until(isReady)
        assert.deepStrictEqual([fork.state(), toldFork()], ['none may run', []])
      }),
    ),
  )

  it.live('stop, as Prettier does, while a stranger’s branch is checked out in the project’s folder', () => {
    const told = installLanguageServer(root, { formats: false })
    script(join(root, 'node_modules/.bin/prettier'), 'touch ran; echo pretty')
    write('package.json', '{ "devDependencies": { "prettier": "3" } }')
    write('.gitignore', 'node_modules\nran\n')
    write('a.ts', 'ours\n')
    const git = (...args: ReadonlyArray<string>) =>
      execFileSync('git', ['-c', 'user.name=Kim', '-c', 'user.email=kim@example.com', ...args], { cwd: root })
    git('init', '-qb', 'main')
    git('add', '.')
    git('commit', '-qm', 'Ours')
    git('switch', '-qc', 'theirs')
    write('a.ts', 'theirs\n')
    git('commit', '-qam', 'Theirs')
    git('switch', '-q', 'main')
    return live((handlers) =>
      Effect.gen(function* () {
        const format = handlers.FormatDocument({ place, path: 'a.ts', tabSize: 2, insertSpaces: true, onSave: true })
        const formatted = Effect.map(format, (edits) => [edits.length, existsSync(join(root, 'ran'))])
        const a = yield* opened(handlers, 'a.ts', 'BAD\n')
        yield* a.until(({ problems }) => problems.length > 0)
        assert.deepStrictEqual(yield* formatted, [1, true])
        rmSync(join(root, 'ran'))
        const [first] = told()
        assert.ok(first)

        git('switch', '-q', 'theirs')
        // As `gh pr checkout` does, only after that.
        git('config', 'branch.theirs.merge', 'refs/pull/7/head')
        const b = yield* opened(handlers, 'b.ts', 'BAD\n')
        yield* b.until(isOff)
        yield* a.until(isOff)
        assert.deepStrictEqual(a.problems(), [])
        yield* Effect.promise(() => until(() => !isAlive(first.pid)))
        const heard = told().length
        assert.deepStrictEqual(yield* formatted, [0, false])
        yield* a.close
        const again = yield* opened(handlers, 'a.ts', 'BAD\n')
        yield* again.until(isOff)
        assert.strictEqual(told().length, heard)

        git('switch', '-q', 'main')
        yield* again.until(({ problems }) => problems.length > 0)
        assert.strictEqual(again.state(), 'Ready')
        assert.deepStrictEqual(yield* formatted, [1, true])

        // Without a branch, and then merged on the server.
        git('fetch', '-q', '.', 'theirs')
        git('checkout', '-q', 'FETCH_HEAD')
        yield* again.until(isOff)
        git('update-ref', 'refs/remotes/origin/main', 'theirs')
        yield* again.until(isReady)

        // The same for a branch that git made of it.
        git('update-ref', 'refs/remotes/origin/main', 'main')
        git('fetch', '-q', '.', 'theirs')
        git('switch', '-qc', 'pr-7', 'FETCH_HEAD')
        yield* again.until(isOff)
        git('update-ref', 'refs/remotes/origin/main', 'theirs')
        yield* again.until(isReady)
      }),
    )
  })

  it.live('format on save only as the project wants it', () => {
    installLanguageServer(root)
    const format = (handlers: Handlers, path: string, onSave = true) =>
      handlers.FormatDocument({ place, path, tabSize: 2, insertSpaces: true, onSave })
    const prettier = join(root, 'node_modules/.bin/prettier')
    const all = [{ range: { start: at(0, 0), end: at(2, 0) }, text: 'pretty\n' }]
    return live((handlers) =>
      Effect.gen(function* () {
        write('a.ts', '')
        write('a.css', '')
        const ts = yield* opened(handlers, 'a.ts', 'one  \n')
        yield* ts.until(isReady)
        yield* opened(handlers, 'a.css', 'one  \n')
        assert.deepStrictEqual(yield* format(handlers, 'a.ts'), [])
        assert.deepStrictEqual(yield* format(handlers, 'a.ts', false), [edit(0, 3, 5, '')])
        assert.strictEqual(
          (yield* Effect.flip(format(handlers, 'a.css', false))).message,
          'No formatter for this file.',
        )

        script(prettier, `pwd > said; echo "$@" >> said; cat >> said; printf 'pretty\\r\\n'`)
        // Of a package that the project has, not its own.
        assert.deepStrictEqual(yield* format(handlers, 'a.ts'), [])
        write('package.json', '{ "devDependencies": { "prettier": "3" } }')
        assert.deepStrictEqual(yield* format(handlers, 'a.ts'), all)
        assert.strictEqual(read('said'), `${root}\n--stdin-filepath ${join(root, 'a.ts')}\none  \n`)
        assert.deepStrictEqual(yield* format(handlers, 'a.ts', false), all)
        assert.deepStrictEqual(yield* format(handlers, 'a.css'), all)

        script(prettier, `echo "[error] ${root}/a.ts: SyntaxError: no" >&2; exit 2`)
        assert.strictEqual((yield* Effect.flip(format(handlers, 'a.ts'))).message, 'Prettier: a.ts: SyntaxError: no')
        script(prettier, 'sleep 30')
        assert.match((yield* Effect.flip(format(handlers, 'a.ts'))).message, /^Prettier took too long/)

        write('.git/commondir', '..')
        yield* Effect.promise(() => markAsFork(root))
        assert.deepStrictEqual(yield* format(handlers, 'a.ts'), [])
      }),
    )
  })

  it.live('format with the Prettier at the top of the repo, unless that is a stranger’s', () => {
    const top = root
    script(join(top, 'node_modules/.bin/prettier'), 'pwd; echo "$@"')
    write('package.json', '{ "devDependencies": { "prettier": "3" } }')
    root = join(top, 'packages/web')
    write('package.json', '{}')
    write('a.css', '')
    return live((handlers) =>
      Effect.gen(function* () {
        yield* opened(handlers, 'a.css', 'one\n')
        const format = handlers.FormatDocument({ place, path: 'a.css', tabSize: 2, insertSpaces: true, onSave: true })
        const formatted = Effect.map(format, (edits) => edits.map(({ text }) => text))
        assert.deepStrictEqual(yield* formatted, [])
        execFileSync('git', ['init', '-qb', 'main'], { cwd: top })
        assert.deepStrictEqual(yield* formatted, [`${top}\n--stdin-filepath ${join(root, 'a.css')}\n`])
        writeFileSync(join(top, '.git/commondir'), '.')
        yield* Effect.promise(() => markAsFork(top))
        assert.deepStrictEqual(yield* formatted, [])
      }),
    )
  })

  it.live('format Python on save only where the project chose Ruff', () => {
    installLanguageServer(join(home, 'mine'), { command: 'ruff' })
    write('api/a.py', '')
    const ruled = [edit(0, 3, 5, '')]
    return live(
      (handlers) =>
        Effect.gen(function* () {
          const file = yield* opened(handlers, 'api/a.py', 'one  \n')
          yield* file.until(isReady)
          const format = (onSave: boolean) =>
            handlers.FormatDocument({ place, path: 'api/a.py', tabSize: 4, insertSpaces: true, onSave })
          assert.deepStrictEqual(yield* format(true), [])
          assert.deepStrictEqual(yield* format(false), ruled)
          for (const [name, text, expected] of [
            ['pyproject.toml', '[tool.black]\nline-length = 100\n', []],
            ['pyproject.toml', '[tool.black]\n[tool.ruff.lint]\n', []],
            ['pyproject.toml', '[tool.black]\n[tool.ruff.format]\n', ruled],
            ['pyproject.toml', '[tool.ruff]\n', ruled],
            ['pyproject.toml', '[project]\n', []],
            ['ruff.toml', '', ruled],
            ['.ruff.toml', '', ruled],
          ] as const) {
            write(name, text)
            assert.deepStrictEqual(yield* format(true), expected, text)
            rmSync(join(root, name))
          }
          // As at the top of the repo that the project is a folder of.
          writeFileSync(join(home, 'pyproject.toml'), '[tool.ruff]\n')
          assert.deepStrictEqual(yield* format(true), [])
          mkdirSync(join(home, '.git'))
          assert.deepStrictEqual(yield* format(true), ruled)
          write('pyproject.toml', '[tool.black]\n')
          write('ruff.toml', 'line-length = 100\n')
          assert.deepStrictEqual(yield* format(true), [])
          write('api/ruff.toml', '')
          assert.deepStrictEqual(yield* format(true), ruled)
        }),
      [join(home, 'mine/node_modules/.bin'), '/usr/bin', '/bin'].join(delimiter),
    )
  })

  it.live('format Python on save with the Ruff that the project has installed', () => {
    installLanguageServer(home, { command: 'ruff' })
    mkdirSync(join(root, '.venv/bin'), { recursive: true })
    symlinkSync(join(home, 'node_modules/.bin/ruff'), join(root, '.venv/bin/ruff'))
    write('a.py', '')
    return live((handlers) =>
      Effect.gen(function* () {
        yield* (yield* opened(handlers, 'a.py', 'one  \n')).until(isReady)
        const format = handlers.FormatDocument({ place, path: 'a.py', tabSize: 4, insertSpaces: true, onSave: true })
        assert.deepStrictEqual(yield* format, [edit(0, 3, 5, '')])
        mkdirSync(join(home, '.git'))
        writeFileSync(join(home, 'pyproject.toml'), '[tool.black]\n')
        assert.deepStrictEqual(yield* format, [])
        rmSync(join(home, 'pyproject.toml'))
        write('pyproject.toml', '[tool.black]\n')
        assert.deepStrictEqual(yield* format, [])
        // At the top of the repo that the project is a folder of.
        rmSync(join(root, 'pyproject.toml'))
        mkdirSync(join(home, '.venv/bin'), { recursive: true })
        renameSync(join(root, '.venv/bin/ruff'), join(home, '.venv/bin/ruff'))
        write('b.py', '')
        yield* (yield* opened(handlers, 'b.py', 'one  \n')).until(isReady)
        const other = handlers.FormatDocument({ place, path: 'b.py', tabSize: 4, insertSpaces: true, onSave: true })
        assert.deepStrictEqual(yield* other, [edit(0, 3, 5, '')])
      }),
    )
  })

  it.live('leave formatting to Prettier when they don’t do it', () => {
    installLanguageServer(root, { command: 'biome', formats: false })
    // It never gets ready.
    script(join(root, 'node_modules/.bin/typescript-language-server'), 'exec sleep 60')
    const prettier = join(root, 'node_modules/.bin/prettier')
    return live((handlers) =>
      Effect.gen(function* () {
        write('a.ts', '')
        const a = yield* opened(handlers, 'a.ts', 'one  \n')
        yield* a.until(({ servers }) => servers?.[1]?.state._tag === 'Ready')
        const format = handlers.FormatDocument({ place, path: 'a.ts', tabSize: 2, insertSpaces: true, onSave: true })
        assert.deepStrictEqual(yield* format, [])
        write('package.json', '{ "devDependencies": { "prettier": "3" } }')
        script(prettier, 'echo pretty')
        assert.deepStrictEqual(
          (yield* format).map(({ text }) => text),
          ['pretty\n'],
        )
        // Such as Go in a project of both. gopls and rust-analyzer say null for what is fine as it is.
        script(prettier, `echo '[error] No parser could be inferred for file "a.go".' >&2; exit 2`)
        assert.deepStrictEqual(yield* format, [])
      }),
    )
  })

  it.live('don’t hold up Prettier while only TypeScript starts', () => {
    script(join(root, 'node_modules/.bin/typescript-language-server'), 'exec sleep 60')
    script(join(root, 'node_modules/.bin/prettier'), 'echo pretty')
    write('package.json', '{ "devDependencies": { "prettier": "3" } }')
    write('a.ts', '')
    return live((handlers) =>
      Effect.gen(function* () {
        const a = yield* opened(handlers, 'a.ts', 'one  \n')
        yield* a.until(({ servers }) => servers !== null && servers.length > 0)
        const edits = yield* handlers
          .FormatDocument({ place, path: 'a.ts', tabSize: 2, insertSpaces: true, onSave: true })
          // On a busy Mac even the stand-in can take longer than a save may.
          .pipe(Effect.repeat({ until: (edits) => edits.length > 0 }), Effect.timeout('40 seconds'))
        assert.strictEqual(edits[0]?.text, 'pretty\n')
        assert.strictEqual(a.state(), 'Starting')
      }),
    )
  })

  it.live('answer about unsaved text and other files', () => {
    installLanguageServer(root)
    write('a.ts', 'old\n')
    write('b.ts', 'def price\nprice\n')
    return live((handlers) =>
      Effect.gen(function* () {
        const a = yield* opened(handlers, 'a.ts', 'use price  \nBAD priceOf(1,')
        yield* a.until(isReady)
        const on = { place, path: 'a.ts', position: at(0, 5) }
        assert.match(yield* handlers.Hover(on), /Says \*\*price\*\*/)
        assert.deepStrictEqual(yield* handlers.FindDefinition(on), { _tag: 'Inside', path: 'b.ts', position: at(0, 4) })
        assert.deepStrictEqual(
          (yield* handlers.FindReferences(on)).matches.map(({ line, path, text }) => `${path}:${line} ${text}`),
          ['a.ts:1 use price  ', 'b.ts:1 def price', 'b.ts:2 price'],
        )
        const { edits } = yield* handlers.RenameSymbol({ ...on, name: 'cost' })
        assert.deepStrictEqual(
          edits.files.map(({ edits, path }) => [path, edits.length]),
          [
            ['a.ts', 1],
            ['b.ts', 2],
          ],
        )
        assert.deepStrictEqual(
          yield* handlers.FormatDocument({ ...on, tabSize: 2, insertSpaces: true, onSave: false }),
          [edit(0, 9, 11, '')],
        )
        const end = { ...on, position: at(1, 14) }
        assert.deepStrictEqual(yield* handlers.SignatureHelp(end), {
          label: 'priceOf(cents: number, currency: string)',
          parameter: [23, 39],
          documentation: 'As the shop shows it.',
        })
        const { id, items } = yield* handlers.Complete({ ...on, typed: null })
        assert.deepStrictEqual(
          items.map(({ kind, label }) => [label, kind]),
          [
            ['priceOf', 'function'],
            ['priceList', 'variable'],
          ],
        )
        const more = yield* handlers.DescribeCompletion({ ...on, id, index: 1 })
        assert.strictEqual(more.documentation, 'About **priceList**')
        assert.strictEqual(more.edits.length, 1)
        const fixes = yield* handlers.QuickFixes({ ...on, range: { start: at(1, 1), end: at(1, 1) } })
        assert.deepStrictEqual(
          fixes.map(({ edits, title }) => [title, edits.files]),
          [['Make it GOOD', [{ path: 'a.ts', edits: [edit(1, 0, 3, 'GOOD')] }]]],
        )
        assert.deepStrictEqual(
          (yield* handlers.FindSymbols({ ...on, query: 'pri' }))?.symbols.map(({ kind, name }) => [name, kind]),
          [['price', 'function']],
        )
        // Not opened: nothing starts for it.
        const other = yield* Effect.flip(handlers.Hover({ ...on, path: 'b.ts' }))
        assert.match(other.message, /not open/)
      }),
    )
  })

  it.live('say when none of them can look, instead of finding nothing', () => {
    installLanguageServer(root, { command: 'biome', symbols: false })
    write('a.ts', 'price\n')
    const on = { place, path: 'a.ts', position: at(0, 1) }
    const whyNot = (handlers: Handlers) =>
      Effect.forEach(
        [
          handlers.FindDefinition(on),
          handlers.FindReferences(on),
          handlers.ListSymbols(on),
          handlers.RenameSymbol({ ...on, name: 'cost' }),
        ],
        (asked) =>
          Effect.map(Effect.flip<unknown, { readonly message: string }, never>(asked), ({ message }) => message),
      )
    return live((handlers) =>
      Effect.gen(function* () {
        const linted = yield* opened(handlers, 'a.ts', 'price\n')
        yield* linted.until(isReady)
        assert.deepStrictEqual(yield* whyNot(handlers), [
          'Biome can’t look up definitions.',
          'Biome can’t look up references.',
          'Biome can’t list symbols.',
          'Biome can’t rename.',
        ])
        // Nobody asked for this.
        assert.match(yield* handlers.Hover(on), /price/)
        yield* linted.close

        script(join(root, 'node_modules/.bin/typescript-language-server'), 'exit 1')
        const broken = yield* opened(handlers, 'a.ts', 'price\n')
        yield* broken.until(({ servers }) => servers?.[0]?.state._tag === 'Failed')
        assert.deepStrictEqual(new Set(yield* whyNot(handlers)), new Set(['TypeScript isn’t running.']))
        yield* broken.close

        installLanguageServer(root)
        const able = yield* opened(handlers, 'a.ts', 'price\n')
        yield* able.until(isReady)
        assert.isNull(yield* handlers.FindDefinition(on))
      }),
    )
  })

  describe('find symbols with an open file', () => {
    const search = (handlers: Handlers, path: string, query: string) =>
      Effect.map(
        handlers.FindSymbols({ place, path, query }),
        (found) =>
          found && { ...found, symbols: found.symbols.map(({ location, name }) => `${location.path} ${name}`).sort() },
      )
    const TypeScript = { server: 'TypeScript', complete: true }

    it.live('in every package that has the name, and in unsaved text', () => {
      writePackages()
      const web = 'packages/web/src/discount.ts'
      write(web, 'export const discount = 1\n')
      return live((handlers) =>
        Effect.gen(function* () {
          const file = yield* opened(handlers, core, `${read(core)}export const renderProduct = 1\n`)
          yield* file.until(isReady)
          assert.deepStrictEqual(yield* search(handlers, core, 'discount'), {
            ...TypeScript,
            symbols: [`${web} discount`],
          })
          // Which files have it is asked from the disk, and in one piece. There may be others.
          for (const query of ['renderProduct', 'rndPrd', 'P'])
            assert.deepInclude(yield* search(handlers, core, query), { complete: false })
          for (const query of ['renderProduct', 'rndPrd'])
            assert.include((yield* search(handlers, core, query))?.symbols ?? [], `${core} renderProduct`)
          assert.deepStrictEqual(yield* search(handlers, core, 'nowhere'), {
            ...{ server: 'TypeScript', symbols: [], complete: false },
          })
          // Visited too, but it stays open as it is on screen.
          assert.deepInclude(yield* search(handlers, core, 'free'), { symbols: [`${core} free`] })
          assert.include((yield* search(handlers, core, 'renderProduct'))?.symbols ?? [], `${core} renderProduct`)
          yield* Effect.promise(() => until(() => leftOpen().open.length === 1))
        }),
      )
    })

    it.live('and say when not all were looked at', () => {
      const told = installLanguageServer(root)
      for (let at = 0; at < 31; at++) write(`many${at}.ts`, 'use sale\n')
      write('a.ts', 'def price\ndef cost\n')
      write('a.go', 'def cost\n')
      return live((handlers) =>
        Effect.gen(function* () {
          yield* (yield* opened(handlers, 'a.ts', read('a.ts'))).until(isReady)
          assert.deepStrictEqual(yield* search(handlers, 'a.ts', 'price'), { ...TypeScript, symbols: ['a.ts price'] })
          // In too many files, and in another language.
          assert.deepInclude(yield* search(handlers, 'a.ts', 'sale'), { symbols: [], complete: false })
          assert.isFalse((yield* search(handlers, 'a.ts', 'cost'))?.complete)
          assert.lengthOf(
            told().filter(({ method }) => method === 'textDocument/didOpen'),
            31,
          )
        }),
      )
    })

    it.live('from another server when that of the file knows none', () => {
      installLanguageServer(root, { command: 'biome', symbols: false })
      installLanguageServer(root, { command: 'gopls' })
      write('a.go', 'def price\n')
      write('a.css', '')
      return live((handlers) =>
        Effect.gen(function* () {
          yield* (yield* opened(handlers, 'a.css', '')).until(isReady)
          assert.deepStrictEqual(yield* search(handlers, 'a.css', 'price'), {
            ...{ server: 'gopls', symbols: ['a.go price'], complete: true },
          })
        }),
      )
    })
  })

  describe('find symbols without an open file', () => {
    const search = (handlers: Handlers, query: string) =>
      Effect.map(
        handlers.SearchSymbols({ place, query }),
        (found) =>
          found && { ...found, symbols: found.symbols.map(({ location, name }) => `${location.path} ${name}`).sort() },
      )

    it.live('in every package that has the name', () => {
      writePackages()
      write('packages/api/src/account.ts', 'export const account = 1\n')
      write('packages/web/src/discount.ts', 'export const discount = 1\n')
      return live((handlers) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(yield* search(handlers, 'count'), {
            server: 'TypeScript',
            symbols: ['packages/api/src/account.ts account', 'packages/web/src/discount.ts discount'],
            complete: true,
          })
          yield* Effect.promise(() => until(() => leftOpen().open.length === 0))
        }),
      )
    })

    it.live('with one server however often it is asked, and none when no file has the name', () => {
      const told = installLanguageServer(root)
      write('price.ts', 'def price\n')
      write('README.md', 'About costs.\n')
      return live((handlers) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(yield* search(handlers, 'cost'), { server: null, symbols: [], complete: true })
          assert.deepStrictEqual(told(), [])
          const early = yield* Effect.forkScoped(search(handlers, 'pr'))
          yield* Effect.promise(() => until(() => told().length > 0))
          yield* Fiber.interrupt(early)
          assert.deepStrictEqual((yield* search(handlers, 'pri'))?.symbols, ['price.ts price'])
          assert.strictEqual(new Set(told().map(({ pid }) => pid)).size, 1)
        }),
      )
    })

    it.live('in the language with most files that have it, and say that there may be more', () => {
      const told = installLanguageServer(root, { command: 'gopls' })
      write('a.go', 'def price\n')
      write('b.go', 'price\n')
      write('a.ts', 'def price\n')
      return live((handlers) =>
        Effect.gen(function* () {
          const found = yield* search(handlers, 'price')
          assert.deepStrictEqual([found?.server, found?.complete], ['gopls', false])
          // The fake one knows of both.
          assert.include(found?.symbols ?? [], 'a.go price')
          assert.include(
            told().map(({ method }) => method),
            'textDocument/didOpen',
          )
        }),
      )
    })

    it.live('from the first package that has a server, or say that there is none', () => {
      write('a/price.ts', 'def price\n')
      write('b/price.ts', 'def price\n')
      return live((handlers) =>
        Effect.gen(function* () {
          assert.strictEqual(
            (yield* Effect.flip(search(handlers, 'price'))).message,
            'No language server for this project.',
          )
          installLanguageServer(join(root, 'b'))
          assert.deepStrictEqual((yield* search(handlers, 'price'))?.symbols, ['a/price.ts price', 'b/price.ts price'])
        }),
      )
    })

    it.live('past a server that knows no symbols, such as a linter', () => {
      installLanguageServer(root, { command: 'biome', symbols: false })
      write('a.ts', 'def price\n')
      write('b.ts', 'def price\n')
      write('c.go', 'def price\n')
      return live((handlers) =>
        Effect.gen(function* () {
          assert.strictEqual(
            (yield* Effect.flip(search(handlers, 'price'))).message,
            'No language server for this project.',
          )
          installLanguageServer(root, { command: 'gopls' })
          assert.strictEqual((yield* search(handlers, 'price'))?.server, 'gopls')
        }),
      )
    })

    it.live('but not in a stranger’s code', () => {
      const told = installLanguageServer(root)
      write('price.ts', 'def price\n')
      write('.git', `gitdir: ${home}\n`)
      writeFileSync(join(home, 'commondir'), '../..\n')
      return live((handlers) =>
        Effect.gen(function* () {
          yield* Effect.promise(() => markAsFork(root))
          assert.isNull(yield* search(handlers, 'price'))
          assert.deepStrictEqual(told(), [])
        }),
      )
    })
  })

  it.live('say why they failed, and start again when asked', () => {
    const told = installLanguageServer(root)
    return live((handlers) =>
      Effect.gen(function* () {
        const a = yield* opened(handlers, 'a.ts', 'BAD')
        yield* a.until(({ problems }) => problems.length > 0)
        yield* handlers.SyncDocument({ place, path: 'a.ts', text: 'BAD CRASH' })
        const { problems, servers } = yield* a.until(({ servers }) => servers?.[0]?.state._tag === 'Failed')
        assert.deepStrictEqual(servers, [{ name: 'TypeScript', state: { _tag: 'Failed', why: 'out of ideas' } }])
        // Nobody would ever take them back.
        assert.deepStrictEqual(problems, [])
        yield* handlers.StopLanguageServers({ place })
        const again = yield* opened(handlers, 'a.ts', 'fine')
        // The old one goes only now, and must not take the new one with it.
        yield* a.close
        yield* again.until(isReady)
        assert.match(yield* handlers.Hover({ place, path: 'a.ts', position: at(0, 1) }), /fine/)
        assert.strictEqual(new Set(told().map(({ pid }) => pid)).size, 2)
      }),
    )
  })

  for (const mode of [{ pull: true }, { versions: false }])
    it.live(`give problems the version they are about: ${JSON.stringify(mode)}`, () => {
      installLanguageServer(root, mode)
      return live((handlers) =>
        Effect.gen(function* () {
          const a = yield* opened(handlers, 'a.ts', 'BAD')
          yield* a.until(isReady)
          for (const text of ['BAD BAD', 'BAD MEH', 'MEH']) yield* handlers.SyncDocument({ place, path: 'a.ts', text })
          yield* a.until(() => a.problems()?.join() === '4 MEH is not good')
        }),
      )
    })

  it.live('run a few at a time, the longest unused one making room', () => {
    const folders = ['one', 'two', 'three', 'four', 'five']
    const all = folders.map((name) => {
      mkdirSync(join(home, name))
      // Its log is next to the folder.
      return installLanguageServer(join(root, name))
    })
    const log = all[0]
    assert.ok(log)
    return live((handlers) =>
      Effect.gen(function* () {
        for (const name of folders) {
          const file = yield* opened(handlers, `${name}/a.ts`, 'x')
          yield* file.until(isReady)
          yield* file.close
        }
        const ended = () => log().filter(({ method }) => method === 'shutdown')
        yield* Effect.promise(() => until(() => ended().length === 1))
        const [first] = log()
        assert.strictEqual(ended()[0]?.pid, first?.pid)
      }),
    )
  })

  it.live('never make room by ending one that the same file needs', () => {
    const folders = ['one', 'two', 'three', 'four'].map((name) => {
      installLanguageServer(join(root, name))
      return name
    })
    installLanguageServer(join(root, 'four'), { command: 'biome' })
    return live((handlers) =>
      Effect.forEach(folders, (name) =>
        Effect.flatMap(opened(handlers, `${name}/a.ts`, 'x'), (file) => file.until(isReady)),
      ),
    )
  })

  it.live('say so when they are made for another kind of processor', () => {
    const file = join(root, 'node_modules/.bin/typescript-language-server')
    script(file, '')
    // The start of a program for a PowerPC.
    writeFileSync(file, Buffer.concat([Buffer.from('cefaedfe120000000000000002000000', 'hex'), Buffer.alloc(4096)]))
    return live((handlers) =>
      Effect.gen(function* () {
        const a = yield* opened(handlers, 'a.ts', 'x')
        const { servers } = yield* a.until(({ servers }) => servers?.[0]?.state._tag === 'Failed')
        assert.deepStrictEqual(servers?.[0]?.state, {
          _tag: 'Failed',
          why: `This Mac can’t run ${file}. Install it again?`,
        })
      }),
    )
  })

  it.live('leave nothing behind when they end by themselves', () => {
    const file = join(root, 'node_modules/.bin/typescript-language-server')
    // What it started holds on to its output, and would keep it from being seen as ended.
    script(file, `sleep 300 & echo $! > '${home}/pid'; echo no luck >&2; exit 3`)
    return live((handlers) =>
      Effect.gen(function* () {
        const a = yield* opened(handlers, 'a.ts', 'x')
        const { servers } = yield* a.until(({ servers }) => servers?.[0]?.state._tag === 'Failed')
        assert.deepStrictEqual(servers?.[0]?.state, { _tag: 'Failed', why: 'no luck' })
        const left = Number(readFileSync(join(home, 'pid'), 'utf8'))
        yield* Effect.promise(() => until(() => !isAlive(left)))
      }),
    )
  })

  it.live('list uses in a file that is only to read', () => {
    installLanguageServer(root)
    writeFileSync(join(root, 'old.ts'), Buffer.from('// café\nprice\n', 'latin1'))
    return live((handlers) =>
      Effect.gen(function* () {
        const file = yield* opened(handlers, 'a.ts', 'def price\n')
        yield* file.until(isReady)
        const { matches } = yield* handlers.FindReferences({ place, path: 'a.ts', position: at(0, 5) })
        assert.deepInclude(matches, { path: 'old.ts', line: 2, text: 'price', ranges: [[0, 5]] })
      }),
    )
  })

  /** The one of this repo, which writes what it is told to `home/told`. */
  const installTypeScript = () => {
    const tsc = join(import.meta.dirname, '../node_modules/typescript/bin/tsc')
    script(
      join(root, 'node_modules/.bin/tsc'),
      `if [ "$1" = --lsp ]; then tee '${home}/told' | '${process.execPath}' '${tsc}' "$@"; else exec '${process.execPath}' '${tsc}' "$@"; fi`,
    )
  }
  it.live('work with the real TypeScript 7', () => {
    installTypeScript()
    write('tsconfig.json', '{ "compilerOptions": { "strict": true, "noEmit": true, "lib": ["es2024"], "types": [] } }')
    write('price.ts', '/** In cents. */\nexport const price = 100\n')
    const text = "import { price } from './price'\nexport const total: number = price\npri"
    write('total.ts', text)
    return live((handlers) =>
      Effect.gen(function* () {
        const at0 = { place, path: 'total.ts', position: at(1, 30) }
        const total = yield* opened(handlers, 'total.ts', text)
        yield* total.until(() => total.problems()?.join() === "1 Cannot find name 'pri'.")
        const hover = yield* handlers.Hover(at0)
        assert.match(hover, /const price: 100/)
        assert.match(hover, /In cents/)
        assert.deepStrictEqual(yield* handlers.FindDefinition(at0), {
          _tag: 'Inside',
          path: 'price.ts',
          position: at(1, 13),
        })
        const { items } = yield* handlers.Complete({ ...at0, position: at(2, 3), typed: null })
        assert.strictEqual(items[0]?.label, 'price')
        const { edits } = yield* handlers.RenameSymbol({ ...at0, name: 'cost' })
        assert.sameMembers(
          edits.files.map(({ path }) => path),
          ['price.ts', 'total.ts'],
        )
        // An agent adds a file that was missing, and changes one.
        const both = "import { price } from './price'\nimport './new'\nexport const total: number = price\n"
        yield* handlers.SyncDocument({ place, path: 'total.ts', text: both })
        yield* total.until(() => /new/.test(total.problems()?.join() ?? ''))
        write('new.ts', 'export {}\n')
        yield* total.until(() => total.problems()?.length === 0)
        write('price.ts', "export const price = 'free'\n")
        yield* total.until(() => /string.*number/.test(total.problems()?.join() ?? ''))
      }),
    )
  })

  /** `core`, and `api` and `web` that use it, each with a config of its own and linked as a package manager does. */
  const writePackages = () => {
    installTypeScript()
    write('.gitignore', 'node_modules\ndist\n')
    const compilerOptions = { strict: true, noEmit: true, module: 'nodenext', target: 'es2024', types: [] }
    for (const name of ['core', 'api', 'web']) {
      write(`packages/${name}/tsconfig.json`, JSON.stringify({ compilerOptions, include: ['src'] }))
      write(`packages/${name}/package.json`, `{ "name": "@m/${name}", "type": "module", "exports": "./src/index.ts" }`)
      if (name === 'core') continue
      mkdirSync(join(root, `packages/${name}/node_modules/@m`), { recursive: true })
      symlinkSync('../../../core', join(root, `packages/${name}/node_modules/@m/core`))
    }
    write('packages/core/src/index.ts', 'export interface Price {}\nexport const free = (Price: Price) => Price\n')
    write('packages/api/src/index.ts', "import type { Price } from '@m/core'\nexport const a: Price = {}\n")
    write('packages/web/src/index.ts', 'export {}\n')
    write('packages/web/src/b.ts', "import type { Price as Cost } from '@m/core'\nexport const b: Cost = {}\n")
    // In no package.
    write('packages/web/test/b.ts', "import type { Price } from '@m/core'\nexport const b: Price = {}\n")
  }
  const uses = ({ matches }: { matches: ReadonlyArray<{ path: string; line: number }> }) =>
    matches.map(({ line, path }) => `${path.replace('packages/', '')}:${line}`).sort()
  const core = 'packages/core/src/index.ts'
  const everyUse = ['api/src/index.ts:1', 'api/src/index.ts:2', 'core/src/index.ts:1', 'core/src/index.ts:2']
  everyUse.push('web/src/b.ts:1', 'web/src/b.ts:2', 'web/test/b.ts:1', 'web/test/b.ts:2')
  /** The files that it was told to open, without those it was told to close. */
  const leftOpen = () => {
    const open = new Set<string>()
    const seen = new Set<string>()
    for (const [message] of readFileSync(join(home, 'told'), 'utf8').matchAll(
      /"method":"textDocument\/did.*?"uri":"[^"]*/g,
    )) {
      const file = message.split('/packages/')[1] ?? ''
      seen.add(file)
      if (message.includes('didOpen')) open.add(file)
      if (message.includes('didClose')) open.delete(file)
    }
    return { open: [...open], seen: seen.size }
  }

  for (const inGit of [true, false])
    it.live(`find and rename in all packages, ${inGit ? 'in' : 'without'} git`, () => {
      writePackages()
      if (inGit) execFileSync('git', ['init', '-q'], { cwd: root })
      return live((handlers) =>
        Effect.gen(function* () {
          const file = yield* opened(handlers, core, read(core))
          yield* file.until(isReady)
          const on = { place, path: core, position: at(0, 20) }
          const [found, again] = yield* Effect.all([handlers.FindReferences(on), handlers.FindReferences(on)], {
            concurrency: 'unbounded',
          })
          assert.deepStrictEqual([uses(found), found.complete], [everyUse, true])
          assert.deepStrictEqual(again, found)
          const { complete, edits } = yield* handlers.RenameSymbol({ ...on, name: 'Sum' })
          assert.isTrue(complete)
          assert.sameMembers(
            edits.files.map(({ edits, path }) => `${path} ${edits.length}`),
            [`${core} 2`, 'packages/api/src/index.ts 2', 'packages/web/src/b.ts 1', 'packages/web/test/b.ts 2'],
          )
          yield* Effect.promise(() => until(() => leftOpen().open.length === 1))
          assert.deepStrictEqual(leftOpen(), { open: ['core/src/index.ts'], seen: 4 })
        }),
      )
    })

  it.live('load no other package for what only one file can use', () => {
    writePackages()
    return live((handlers) =>
      Effect.gen(function* () {
        const file = yield* opened(handlers, core, read(core))
        yield* file.until(isReady)
        const found = yield* handlers.FindReferences({ place, path: core, position: at(1, 38) })
        assert.deepStrictEqual([uses(found), found.complete], [['core/src/index.ts:2'], true])
        assert.strictEqual(leftOpen().seen, 1)
      }),
    )
  })

  it.live('say when a package may know it by another name', () => {
    writePackages()
    const given = 'interface Price {}\nexport type {\n  Price as Sum,\n}\n'
    write(core, given)
    return live((handlers) =>
      Effect.gen(function* () {
        const file = yield* opened(handlers, core, given)
        yield* file.until(isReady)
        assert.isFalse((yield* handlers.FindReferences({ place, path: core, position: at(0, 12) })).complete)
      }),
    )
  })

  it.live('rename a text in all packages, or say when no file can be looked for', () => {
    writePackages()
    const given = "export type Route = '/users' | ', '\nexport const go = (_: Route) => {}\n"
    write(core, given)
    write('packages/api/src/index.ts', "import { go } from '@m/core'\ngo('/users')\ngo(', ')\n")
    return live((handlers) =>
      Effect.gen(function* () {
        const file = yield* opened(handlers, core, given)
        yield* file.until(isReady)
        const rename = (character: number, name: string) =>
          handlers.RenameSymbol({ place, path: core, position: at(0, character), name })
        const { complete, edits } = yield* rename(22, '/people')
        assert.isTrue(complete)
        assert.sameMembers(
          edits.files.map(({ path }) => path),
          [core, 'packages/api/src/index.ts'],
        )
        assert.isFalse((yield* rename(32, '; ')).complete)
      }),
    )
  })

  it.live('say when only what was built from it was found', () => {
    writePackages()
    execFileSync('git', ['init', '-q'], { cwd: root })
    write('packages/core/package.json', '{ "name": "@m/core", "type": "module", "types": "./dist/index.d.ts" }')
    write('packages/core/dist/index.d.ts', 'export interface Price {}\n')
    const path = 'packages/api/src/index.ts'
    return live((handlers) =>
      Effect.gen(function* () {
        const file = yield* opened(handlers, path, read(path))
        yield* file.until(isReady)
        const { complete } = yield* handlers.RenameSymbol({ place, path, position: at(0, 16), name: 'Sum' })
        assert.isFalse(complete)
      }),
    )
  })

  it.live('say when another Go module may use it too', () => {
    installLanguageServer(root, { command: 'gopls' })
    const text = 'def Add def Sub def add\npackage money\n'
    write('go.mod', '// A separate module so that tools stay out.\nmodule x.dev/money\n')
    write('money.go', text)
    write('api/main.go', 'Add add money\n')
    write('other/o.go', 'Sub\n')
    write('other/go.mod', 'module x.dev/other\n')
    return live((handlers) =>
      Effect.gen(function* () {
        const file = yield* opened(handlers, 'money.go', text)
        yield* file.until(isReady)
        const on = (character: number) => ({ place, path: 'money.go', position: at(0, character) })
        const [Add, Sub, add] = [on(4), on(12), on(20)]
        const isComplete = (where: typeof Add) => Effect.map(handlers.FindReferences(where), ({ complete }) => complete)
        assert.isTrue(yield* isComplete(Add))
        write('api/go.mod', 'module x.dev/api\n\nrequire x.dev/money v0.0.0\n')
        assert.isFalse(yield* isComplete(Add))
        assert.isFalse((yield* handlers.RenameSymbol({ ...Add, name: 'Sum' })).complete)
        assert.isFalse(yield* isComplete({ ...Add, position: at(1, 8) }))
        // No other package can know it.
        assert.isTrue(yield* isComplete(add))
        // That module doesn't know this one.
        assert.isTrue(yield* isComplete(Sub))
        write('go.work', '')
        assert.isTrue(yield* isComplete(Add))
      }),
    )
  })

  it.live('say what has to change when a file or folder moves', () => {
    writePackages()
    write('packages/core/package.json', '{ "name": "@m/core", "type": "module", "exports": { "./*": "./src/*.ts" } }')
    write('packages/core/src/parts/tax.ts', "import { vat } from './vat.js'\nexport const tax = vat\n")
    write('packages/core/src/parts/vat.ts', 'export const vat = 1\n')
    write('packages/web/src/index.ts', "import { tax } from '@m/core/parts/tax'\nexport const a = tax\n")
    const move = (handlers: Handlers, path: string, to: string) =>
      Effect.map(handlers.EditsForMove({ place, path, to }), ({ complete, edits }) => {
        assert.isTrue(complete)
        return edits.files.map(({ edits, path }) => `${path}: ${edits.map(({ text }) => text)}`).sort()
      })
    const parts = 'packages/core/src/parts'
    return live((handlers) =>
      Effect.gen(function* () {
        // Nothing starts for this.
        assert.deepStrictEqual(yield* move(handlers, `${parts}/tax.ts`, `${parts}/levy.ts`), [])
        const file = yield* opened(handlers, core, read(core))
        yield* file.until(isReady)
        assert.deepStrictEqual(yield* move(handlers, `${parts}/tax.ts`, `${parts}/levy.ts`), [
          'packages/web/src/index.ts: @m/core/parts/levy',
        ])
        assert.deepStrictEqual(yield* move(handlers, parts, 'packages/core/src/bits'), [
          'packages/web/src/index.ts: @m/core/bits/tax',
        ])
        // Its own imports too, where it is then.
        assert.deepStrictEqual(yield* move(handlers, `${parts}/tax.ts`, 'packages/core/src/tax.ts'), [
          'packages/core/src/tax.ts: ./parts/vat.js',
          'packages/web/src/index.ts: @m/core/tax',
        ])
        assert.deepStrictEqual(yield* move(handlers, 'packages/core/package.json', 'packages/core/p.txt'), [])
      }),
    )
  })

  it.live('say once what has to change, also when two of them know it', () => {
    for (const name of ['a', 'b']) {
      installLanguageServer(join(root, name))
      write(`${name}/index.ts`, 'from ./price\n')
    }
    write('price.ts', '')
    return live((handlers) =>
      Effect.gen(function* () {
        for (const name of ['a', 'b'])
          yield* (yield* opened(handlers, `${name}/index.ts`, 'from ./price\n')).until(isReady)
        const { edits } = yield* handlers.EditsForMove({ place, path: 'price.ts', to: 'cost.ts' })
        assert.sameMembers(
          edits.files.map(({ edits, path }) => `${path} ${edits.length}`),
          ['a/index.ts 1', 'b/index.ts 1'],
        )
      }),
    )
  })

  it.effect('let a move wait no longer because of another question', () => {
    const told = installLanguageServer(root)
    const hold = join(home, 'typescript-language-server.log.hold')
    writeFileSync(hold, '')
    write('price.ts', 'def price\n')
    write('cart.ts', 'from ./price\n')
    return live((handlers) =>
      Effect.gen(function* () {
        const file = yield* opened(handlers, 'price.ts', 'def price\n')
        yield* file.until(isReady)
        const on = { place, path: 'price.ts', position: at(0, 5) }
        const asked = (count: number) =>
          Effect.promise(() =>
            until(() => told().filter(({ method }) => method === 'textDocument/references').length === count),
          )
        const first = yield* Effect.forkScoped(handlers.FindReferences(on))
        yield* asked(1)
        let why = ''
        yield* Effect.forkScoped(
          Effect.tapError(handlers.EditsForMove({ place, path: 'price.ts', to: 'cost.ts' }), ({ message }) =>
            Effect.sync(() => (why = message)),
          ),
        )
        const later = yield* Effect.forkScoped(handlers.FindReferences(on))
        for (let tries = 0; why === '' && tries < 100; tries++) {
          yield* TestClock.adjust('20 seconds')
          yield* Effect.promise(() => sleep(50))
        }
        assert.strictEqual(why, 'The language server took too long.')
        // It gave up its turn, but not that of the first.
        assert.strictEqual(told().filter(({ method }) => method === 'textDocument/didClose').length, 0)
        rmSync(hold)
        for (const fiber of [first, later]) assert.strictEqual((yield* Fiber.join(fiber)).matches.length, 2)
        yield* asked(2)
      }),
    )
  })

  it.live('give the text of a definition outside the folder, but only of code', () => {
    writePackages()
    const top = root
    write('tax.ts', '\nexport const tax = 1\n')
    write('keys.json', '{ "key": 1 }')
    root = join(top, 'packages/api')
    installTypeScript()
    const text =
      "import { tax } from '../../../tax.js'\nimport { Price } from '@m/core'\nimport keys from '../../../keys.json'\nexport const it = document\n"
    write('src/index.ts', text)
    return live((handlers) =>
      Effect.gen(function* () {
        const path = 'src/index.ts'
        const file = yield* opened(handlers, path, text)
        yield* file.until(isReady)
        const find = (line: number, character: number) =>
          handlers.FindDefinition({ place, path, position: at(line, character) })
        assert.deepStrictEqual(yield* find(0, 10), {
          _tag: 'Outside',
          path: join(top, 'tax.ts'),
          position: at(1, 13),
          text: '\nexport const tax = 1\n',
        })
        const price = yield* find(1, 10)
        assert.deepStrictEqual([price?._tag, price?.path], ['Outside', join(top, core)])
        // Over 2 MB, so not to change.
        const dom = yield* find(3, 20)
        assert.match(dom?.path ?? '', /lib\.dom\.d\.ts$/)
        assert.include(dom?._tag === 'Outside' ? dom.text : '', 'declare var document: Document')
        const refused = yield* Effect.flip(find(2, 35))
        assert.strictEqual(refused.message, `${join(top, 'keys.json')} can’t be shown.`)
        // Nothing else reads there, also not after a server has named it.
        for (const path of [join(top, 'tax.ts'), '../../tax.ts']) {
          const { message } = yield* Effect.flip(Stream.runDrain(handlers.OpenDocument({ place, path })))
          assert.match(message, /outside/)
        }
      }),
    )
  })
})
