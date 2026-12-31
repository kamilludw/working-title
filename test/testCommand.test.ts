import { describe, expect, it } from 'vitest'
import { commandToOffer, wholeTests } from '../src/backend/care/testCommand.ts'
import { type Item, ItemId, type ItemStatus } from '../src/shared/domain.ts'

describe('the command that runs all tests', () => {
  const of = (line: string) => wholeTests(line, '/shop')
  it('is found in what an agent ran, without what only reads', () => {
    for (const [line, command = line] of [
      ['pnpm test 2>&1 | tail -20', 'pnpm test'],
      ['cd /shop && npm run test 2>&1 | grep -E "fail|pass"', 'npm run test'],
      ['git status --short; pnpm test > run.log; tail run.log', 'pnpm test'],
      ['set -o pipefail; timeout 600 pnpm  test | tail', 'pnpm test'],
      ['pnpm test >run.log 2>&1', 'pnpm test'],
      ['pnpm test &> "my run.log"', 'pnpm test'],
      ['go test ./...'],
      ['cargo test'],
      ['pytest'],
      ['uv run pytest'],
      ['python -m pytest'],
      ['npx vitest run'],
      ['bun test'],
      ['make test'],
    ])
      expect([line, of(line as string)]).toEqual([line, command])
  })
  it('is none with a file, a filter, an option, another folder, a variable or a second command', () => {
    for (const line of [
      'pnpm test a.test.ts',
      'pnpm test "a b"',
      'pnpm test -- -t total',
      'pnpm --filter web test',
      'pnpm test:unit',
      'go test ./cart',
      'cargo test cart',
      'pytest -x',
      'pytest `cat failed.txt`',
      'pytest $(cat failed.txt)',
      'pytest 2>&1 tests/a.py',
      'pytest > run.log tests/a.py',
      'cd web && pnpm test',
      'cd "/shop" && pnpm test',
      'pushd web; pnpm test',
      'CI=1 pnpm test',
      'env CI=1 pnpm test',
      'export CI=1; pnpm test',
      'source .venv/bin/activate && pytest',
      'pnpm lint && pnpm test',
      'pnpm vitest',
      'ssh box pnpm test',
      'tail run.log',
      '',
    ])
      expect([line, of(line)]).toEqual([line, null])
  })
})

describe('the command that a chat offers', () => {
  const GREEN = '      Tests  14 passed (14)'
  const RED = '      Tests  2 failed | 12 passed (14)'
  const ran = (command: string, output: string, status: ItemStatus = 'completed', more: object = {}): Item => ({
    ...{ id: ItemId.make(command), status },
    content: { _tag: 'Command', command, output, ...more },
  })
  const of = (...items: ReadonlyArray<Item>) => commandToOffer(items, '/shop')
  it('is that of a run which passed, with none that failed after it', () => {
    const all = ran('pnpm test', GREEN)
    expect(of(all)).toBe('pnpm test')
    expect(of(all, ran('pnpm vitest run a.test.ts', GREEN), ran('cat run.log', RED))).toBe('pnpm test')
    expect(of(all, ran('pnpm vitest run a.test.ts', RED, 'failed'))).toBeNull()
    expect(of(ran('pnpm test | tail', RED, 'failed'), all)).toBe('pnpm test')
  })
  it('is none without a summary, when more went wrong, or from another folder', () => {
    expect(of(ran('pnpm test', ''))).toBeNull()
    expect(of(ran('pnpm test', GREEN, 'failed'))).toBeNull()
    expect(of(ran('pnpm test', GREEN, 'interrupted'))).toBeNull()
    expect(of(ran('pnpm test', `${GREEN}\nsrc/a.ts(1,7): error TS2322: x`))).toBeNull()
    expect(of(ran('pnpm test', GREEN, 'completed', { cwd: '/shop/web' }))).toBeNull()
  })
})
