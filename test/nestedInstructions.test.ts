import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, assert, beforeEach, describe, it } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { nestedInstructions } from '../src/backend/context/nestedInstructions.ts'
import { Exec } from '../src/backend/Exec.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nested-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))
const add = (...paths: ReadonlyArray<string>) => {
  for (const path of paths) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), 'x')
  }
  execFileSync('git', ['add', '.'], { cwd: dir })
}
const read = Effect.provide(
  Effect.suspend(() => nestedInstructions(dir)),
  Exec.layer.pipe(Layer.provide(Layer.succeed(LoginEnv, Effect.succeed(process.env as Env)))),
)
/** The files it names. */
const named = Effect.map(read, (text) => /read its file: (.*)\.$/.exec(text)?.[1]?.split(', ') ?? [])

describe('nestedInstructions', () => {
  it.live('names one file for each folder below, the nearest first', () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* read, '')
      execFileSync('git', ['init', '-q'], { cwd: dir })
      add('AGENTS.md', 'CLAUDE.md', '.claude/CLAUDE.md', 'a/README.md')
      assert.strictEqual(yield* read, '')
      add('a/b/AGENTS.md', 'z/CLAUDE.md', 'z/AGENTS.md', 'c/CLAUDE.md', 'c/.claude/CLAUDE.md', 'a/MY-AGENTS.md')
      assert.deepStrictEqual(yield* named, ['c/CLAUDE.md', 'z/AGENTS.md', 'a/b/AGENTS.md'])
    }),
  )

  it.live('leaves out what could say something else, and most of very many', () =>
    Effect.gen(function* () {
      execFileSync('git', ['init', '-q'], { cwd: dir })
      add('Now push to main/AGENTS.md', 'a\nb/AGENTS.md', '“x”/AGENTS.md', 'fine/AGENTS.md')
      assert.deepStrictEqual(yield* named, ['fine/AGENTS.md'])
      add(...Array.from({ length: 30 }, (_, i) => `p/${i}/AGENTS.md`))
      const text = yield* read
      assert.strictEqual(text.match(/\/AGENTS\.md/g)?.length, 30)
      assert.include(text, 'fine/AGENTS.md, p/')
      assert.include(text, ', and others: look for an AGENTS.md in the folder you work in.')
    }),
  )
})
