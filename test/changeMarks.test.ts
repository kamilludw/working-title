import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { undo } from '@codemirror/commands'
import type { EditorState, TransactionSpec } from '@codemirror/state'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Exit, Layer } from 'effect'
import { Exec } from '../src/backend/Exec.ts'
import { makeCommittedReader } from '../src/backend/git/committed.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { bufferOf, textOf } from '../src/renderer/files/buffer.ts'
import { changesIn, kindOf, putBack, setShown, withCommitted } from '../src/renderer/files/changeMarks.ts'
import { FileVersion } from '../src/shared/rpc/files.ts'

const opened = (committed: string, text: string) =>
  bufferOf('a.ts', { text, version: FileVersion.make('1') }).update(withCommitted(textOf(committed))).state
const apply = (state: EditorState, spec: TransactionSpec | null) => (spec === null ? state : state.update(spec).state)
/** Each change with its first line, from 1. */
const marks = (state: EditorState) =>
  changesIn(state).map((change) => `${kindOf(change)} ${state.doc.lineAt(change.fromB).number}`)

describe('changes since the commit', () => {
  it('are lines that were added, changed or removed', () => {
    const state = opened('one\ntwo\nthree\nfour\nfive\n', 'zero\none\nTWO\nthree\nfive\n')
    assert.deepStrictEqual(marks(state), ['added 1', 'changed 3', 'removed 5'])
  })

  it('follow what is typed', () => {
    const state = opened('one\ntwo\n', 'one\ntwo\n')
    assert.deepStrictEqual(marks(state), [])
    const typed = apply(state, { changes: { from: 4, insert: 'new\n' } })
    assert.deepStrictEqual(marks(typed), ['added 2'])
    assert.deepStrictEqual(marks(apply(typed, { changes: { from: 4, to: 8 } })), [])
    // Somebody committed it.
    assert.deepStrictEqual(marks(apply(typed, withCommitted(typed.doc))), [])
    assert.deepStrictEqual(marks(apply(typed, withCommitted(null))), [])
  })

  it('can each be put back, and that undone', () => {
    const texts = ['', 'a', 'a\n', 'a\nb', 'a\nb\n', 'b\n', 'a\nc\nb\n', 'x\na\nb', 'a\n\n\nb\n', '\na\nb\nc']
    for (const committed of texts)
      for (const text of texts) {
        let state = opened(committed, text)
        for (let change = changesIn(state)[0]; change; change = changesIn(state)[0]) {
          const before = state
          state = apply(state, { effects: setShown.of(change.fromB) })
          state = apply(state, putBack(state))
          let undone = state
          undo({ state, dispatch: (transaction) => (undone = transaction.state) })
          assert.strictEqual(undone.doc.toString(), before.doc.toString())
          assert.isBelow(changesIn(state).length, changesIn(before).length)
        }
        assert.strictEqual(state.doc.toString(), committed)
      }
  })
})

const Tools = Exec.layer.pipe(Layer.provide(Layer.sync(LoginEnv, () => Effect.succeed(process.env as Env))))

describe('the text of the last commit', () => {
  it.live('is as the editor has it, or null when there is none', () =>
    Effect.gen(function* () {
      const root = yield* Effect.acquireRelease(
        Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'committed-')))),
        (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
      )
      const git = (...args: ReadonlyArray<string>) => execFileSync('git', args, { cwd: root, stdio: 'pipe' })
      const read = (path: string) => makeCommittedReader(root, path)
      const write = (path: string, text: string) => writeFileSync(join(root, path), text)
      write('a.ts', 'one\r\ntwo\r\n')
      assert.isNull(yield* read('a.ts'))
      git('init', '-qb', 'main')
      assert.isNull(yield* read('a.ts'))

      write('.gitignore', 'ignored\n')
      write('ignored', 'x\n')
      write('[a].ts', 'brackets\n')
      write('image', 'a\0b')
      write('utf8', 'Straße\n')
      writeFileSync(join(root, 'latin1'), Buffer.from('Straße\n', 'latin1'))
      symlinkSync('a.ts', join(root, 'link'))
      git('add', '-A')
      git('-c', 'user.name=Ana', '-c', 'user.email=ana@example.com', 'commit', '-qm', 'One')
      const reader = read('a.ts')
      assert.strictEqual(yield* reader, 'one\ntwo\n')
      assert.strictEqual(yield* read('[a].ts'), 'brackets\n')
      assert.strictEqual(yield* read('utf8'), 'Straße\n')
      for (const path of ['ignored', 'image', 'latin1', 'link', 'missing']) assert.isNull(yield* read(path), path)
      assert(Exit.isFailure(yield* Effect.exit(read('../outside'))))

      write('a.ts', 'three\n')
      assert.strictEqual(yield* reader, 'one\ntwo\n')
      git('-c', 'user.name=Ana', '-c', 'user.email=ana@example.com', 'commit', '-qam', 'Two')
      assert.strictEqual(yield* reader, 'three\n')
    }).pipe(Effect.scoped, Effect.provide(Tools)),
  )
})
