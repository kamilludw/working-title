import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, assert, beforeEach, describe, it } from '@effect/vitest'
import { Effect, Fiber, Layer, Stream } from 'effect'
import { Exec } from '../src/backend/Exec.ts'
import { Watcher } from '../src/backend/files/Watcher.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { bestOf } from '../src/backend/language/completions.ts'
import { connect } from '../src/backend/language/connection.ts'
import { applyEdits, languageHandlers } from '../src/backend/language/handlers.ts'
import { findServers, toolFolders } from '../src/backend/language/known.ts'
import * as protocol from '../src/backend/language/protocol.ts'
import { globToRegExp } from '../src/backend/language/watched.ts'
import { Threads } from '../src/backend/Threads.ts'
import { markAsFork } from '../src/backend/worktrees/head.ts'
import { type Place, ProjectId } from '../src/shared/domain.ts'
import { applyChanges, changedLines, linesWith, toChanges } from '../src/shared/edits.ts'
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
const until = async <A>(look: () => A | null | undefined | false): Promise<A> => {
  for (const end = Date.now() + 15_000; Date.now() < end; await sleep(20)) {
    const found = look()
    if (found) return found
  }
  return assert.fail('it never came')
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
  it('looks no further up than the folder', () => {
    assert.deepStrictEqual(toolFolders('/code/shop', 'web/src/a.ts'), [
      '/code/shop/web/src/node_modules/.bin',
      '/code/shop/web/node_modules/.bin',
      '/code/shop/node_modules/.bin',
    ])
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
    const lines = await applyEdits(root, files('b.ts'), later)
    assert.strictEqual(read('a.ts'), 'one\r\ntwo\r\nand\r\n')
    assert.strictEqual(read('b.ts'), 'two\n')
    assert.deepStrictEqual(
      lines.map(({ line, path }) => `${path}:${line}`),
      ['a.ts:2', 'b.ts:1'],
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
      state: () => seen.now?.servers.map(({ state }) => state._tag).join(),
      problems: () =>
        seen.now?.problems.flatMap(({ items, version }) => items.map((item) => `${version} ${item.message}`)),
      until: (look: (state: DocumentState) => boolean) =>
        Effect.promise(() => until(() => seen.now && look(seen.now) && seen.now)),
    }
  })
  const isReady = ({ servers }: DocumentState) =>
    servers.length > 0 && servers.every(({ state }) => state._tag === 'Ready')
  const live = (test: (handlers: Handlers) => Effect.Effect<void, unknown, import('effect').Scope.Scope>) =>
    Effect.flatMap(languageHandlers, test).pipe(Effect.scoped, Effect.provide(services()), Effect.orDie)
  const isAlive = (pid: number) => {
    try {
      return process.kill(pid, 0)
    } catch {
      return false
    }
  }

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
        assert.deepStrictEqual([fork.state(), toldFork()], ['', []])
      }),
    ),
  )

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
        assert.deepStrictEqual(yield* handlers.FindDefinition(on), [{ path: 'b.ts', position: at(0, 4) }])
        assert.deepStrictEqual(
          (yield* handlers.FindReferences(on)).map(({ line, path, text }) => `${path}:${line} ${text}`),
          ['a.ts:1 use price  ', 'b.ts:1 def price', 'b.ts:2 price'],
        )
        const { files } = yield* handlers.RenameSymbol({ ...on, name: 'cost' })
        assert.deepStrictEqual(
          files.map(({ edits, path }) => [path, edits.length]),
          [
            ['a.ts', 1],
            ['b.ts', 2],
          ],
        )
        assert.deepStrictEqual(yield* handlers.FormatDocument({ ...on, tabSize: 2, insertSpaces: true }), [
          edit(0, 9, 11, ''),
        ])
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
          (yield* handlers.FindSymbols({ ...on, query: 'pri' })).map(({ kind, name }) => [name, kind]),
          [['price', 'function']],
        )
        // Not opened: nothing starts for it.
        const other = yield* Effect.flip(handlers.Hover({ ...on, path: 'b.ts' }))
        assert.match(other.message, /not open/)
      }),
    )
  })

  it.live('say why they failed, and start again when asked', () => {
    const told = installLanguageServer(root)
    return live((handlers) =>
      Effect.gen(function* () {
        const a = yield* opened(handlers, 'a.ts', 'BAD')
        yield* a.until(({ problems }) => problems.length > 0)
        yield* handlers.SyncDocument({ place, path: 'a.ts', text: 'BAD CRASH' })
        const { problems, servers } = yield* a.until(({ servers }) => servers[0]?.state._tag === 'Failed')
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
        const { servers } = yield* a.until(({ servers }) => servers[0]?.state._tag === 'Failed')
        assert.deepStrictEqual(servers[0]?.state, {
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
        const { servers } = yield* a.until(({ servers }) => servers[0]?.state._tag === 'Failed')
        assert.deepStrictEqual(servers[0]?.state, { _tag: 'Failed', why: 'no luck' })
        const left = Number(readFileSync(join(home, 'pid'), 'utf8'))
        yield* Effect.promise(() => until(() => !isAlive(left)))
      }),
    )
  })

  it.live('work with the real TypeScript 7', () => {
    const tsc = join(import.meta.dirname, '../node_modules/typescript/bin/tsc')
    script(join(root, 'node_modules/.bin/tsc'), `exec '${process.execPath}' '${tsc}' "$@"`)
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
        assert.deepStrictEqual(yield* handlers.FindDefinition(at0), [{ path: 'price.ts', position: at(1, 13) }])
        const { items } = yield* handlers.Complete({ ...at0, position: at(2, 3), typed: null })
        assert.strictEqual(items[0]?.label, 'price')
        const { files } = yield* handlers.RenameSymbol({ ...at0, name: 'cost' })
        assert.sameMembers(
          files.map(({ path }) => path),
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
})
