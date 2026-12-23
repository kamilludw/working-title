import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NodeServices } from '@effect/platform-node'
import { it as effect } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { describe, expect, it } from 'vitest'
import { Exec } from '../src/backend/Exec.ts'
import { listFiles } from '../src/backend/files/listFiles.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { diffLines } from '../src/renderer/diffLines.ts'
import { matchesIn } from '../src/renderer/finding.ts'
import { filesMatching, mentionAt, mentionFile } from '../src/renderer/mentions.ts'
import { summaryOf, toRows } from '../src/renderer/rows.ts'
import { type Item, type ItemContent, ItemId, type ItemStatus } from '../src/shared/domain.ts'

const item = (id: string, content: ItemContent, status: ItemStatus = 'completed'): Item => ({
  id: ItemId.make(id),
  status,
  content,
})
const run = (id: string, status?: ItemStatus) => item(id, { _tag: 'Command', command: id, output: '' }, status)
const tool = (id: string, name: string) => item(id, { _tag: 'Tool', name, input: '', output: '' })
const says = (id: string, text: string) => item(id, { _tag: 'AgentMessage', text })

describe('@ mentions', () => {
  it('begin at a word, and end at the caret', () => {
    expect(mentionAt('@', 1)).toEqual({ from: 0, query: '' })
    expect(mentionAt('see (@src/a', 11)).toEqual({ from: 5, query: 'src/a' })
    expect(mentionAt('see @src here', 6)).toEqual({ from: 4, query: 's' })
    for (const text of ['me@example', '@a b', 'a']) expect(mentionAt(text, text.length)).toBeNull()
  })
  it('become a path that is one word to the agent', () => {
    const at = { from: 4, query: 'th' }
    expect(mentionFile('see @th now', at, 'a/Thread.ts')).toEqual({ text: 'see a/Thread.ts now', caret: 16 })
    expect(mentionFile('see @th', at, 'my notes.md').text).toBe('see "my notes.md" ')
  })
  it('find the file by its name before its folders, in no time among 50,000', () => {
    const files = Array.from({ length: 50_000 }, (_, i) => `apps/service-${i % 100}/src/modules/part-${i}/handler.ts`)
    const all = ['thread/view/index.ts', 'src/renderer/ThreadView.tsx', ...files, 'src/ThreadViewer.tsx']
    expect(filesMatching(all, 'threadview', 8).slice(0, 2)).toEqual([
      'src/renderer/ThreadView.tsx',
      'src/ThreadViewer.tsx',
    ])
    expect(filesMatching(all, 'service-7/handler', 1)[0]).toMatch(/^apps\/service-7/)
    expect(filesMatching(all, 'zzz', 8)).toEqual([])
    filesMatching(all, 'e', 8)
    const start = performance.now()
    filesMatching(all, 'e', 8)
    filesMatching(all, 'handler', 8)
    // Generous, for a busy machine: it takes about 15 ms each.
    expect(performance.now() - start).toBeLessThan(300)
  })
})

describe('transcript rows', () => {
  it('fold what succeeded in a row, but keep the rest in sight', () => {
    const rows = toRows([
      says('hi', 'hi'),
      run('a'),
      item('silent', { _tag: 'Reasoning', text: '' }),
      tool('b', 'Read /x'),
      run('bad', 'failed'),
      run('c'),
      run('now', 'running'),
    ])
    expect(rows.map(({ items, key }) => [key, items.length])).toEqual([
      ['hi', 1],
      ['a', 2],
      ['bad', 1],
      ['c', 1],
      ['now', 1],
    ])
  })
  it('say what was done', () => {
    const items = [run('a'), run('b'), tool('c', 'Read /x'), tool('d', 'Read /x'), tool('e', 'Grep foo')]
    expect(summaryOf(items)).toBe('Ran 2 commands, read 1 file, searched once')
    expect(summaryOf([tool('a', 'jira · search'), tool('b', 'Skill pdf')])).toBe('Used 2 tools')
  })
})

describe('diffs', () => {
  const kinds = (kind: 'add' | 'delete' | 'update', diff: string) => diffLines(kind, diff).map((line) => line.kind)
  it('tell added from removed lines', () => {
    expect(kinds('update', '@@ -1,2 +1,2 @@\n a\n-b\n+c\n')).toEqual(['place', 'same', 'removed', 'added'])
    expect(kinds('update', '-b\n+c')).toEqual(['removed', 'added'])
  })
  it('take a whole file for what it is', () => {
    expect(diffLines('add', '- a list\n\ntext')).toEqual([
      { kind: 'added', text: '+- a list' },
      { kind: 'added', text: '+' },
      { kind: 'added', text: '+text' },
    ])
    expect(kinds('delete', 'text')).toEqual(['removed'])
    expect(kinds('update', '- a list\ntext')).toEqual(['same', 'same'])
    expect(kinds('add', '')).toEqual([])
  })
})

describe('finding', () => {
  it('looks past case and Markdown, in everything that is shown', () => {
    const items = [
      says('a', 'Use **bold** text, bold text'),
      item('b', { _tag: 'Command', command: 'ls', output: 'BOLD TEXT' }),
      item('c', { _tag: 'FileChange', changes: [{ path: 'bold.ts', kind: 'add', diff: 'x' }] }),
    ]
    expect(matchesIn(items, 'bold text')).toEqual([
      { item: 'a', nth: 0 },
      { item: 'a', nth: 1 },
      { item: 'b', nth: 0 },
    ])
    expect(matchesIn(items, 'bold.ts')).toHaveLength(1)
    expect(matchesIn(items, ' ')).toEqual([])
  })
})

describe('files of a place', () => {
  const live = Exec.layer.pipe(
    Layer.provide(Layer.sync(LoginEnv, () => process.env as Env)),
    Layer.provide(NodeServices.layer),
  )
  effect.live('are what git knows and what is new, relative to the folder', () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), 'files-'))),
        (path) => Effect.sync(() => rmSync(path, { recursive: true })),
      )
      expect((yield* Effect.flip(listFiles(dir))).message).toContain('not a git repository')
      mkdirSync(join(dir, 'sub'))
      for (const name of ['old.ts', 'sub/höhe 1.ts', 'sub/ignored.log', '.gitignore'])
        writeFileSync(join(dir, name), '*.log\n')
      execFileSync('git', ['init', '-q'], { cwd: dir })
      execFileSync('git', ['add', 'old.ts'], { cwd: dir })
      expect([...(yield* listFiles(dir))].sort()).toEqual(['.gitignore', 'old.ts', 'sub/höhe 1.ts'])
      expect(yield* listFiles(join(dir, 'sub'))).toEqual(['höhe 1.ts'])
    }).pipe(Effect.provide(live)),
  )
})
