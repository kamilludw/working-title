import { describe, expect, it } from 'vitest'
import { askToReviewAgain, askToReviewChanges, saidIn } from '../src/shared/asks.ts'
import { type Item, type ItemContent, ItemId, type ItemStatus } from '../src/shared/domain.ts'
import { seenRuns } from '../src/shared/seenRuns.ts'

const RED = ' Test Files  1 failed (1)\n      Tests  1 failed | 2 passed (3)'
const GREEN = ' Test Files  1 passed (1)\n      Tests  3 passed (3)'

let count = 0
const item = (content: ItemContent, status: ItemStatus = 'completed'): Item => ({
  id: ItemId.make(`${++count}`),
  status,
  content,
})
const ran = (command: string, output = '', status?: ItemStatus) => item({ _tag: 'Command', command, output }, status)
const check = (status: ItemStatus, output = '') => item({ _tag: 'Check', command: 'pnpm check', output }, status)
const edit = (...paths: ReadonlyArray<string>) =>
  item({ _tag: 'FileChange', changes: paths.map((path) => ({ path, kind: 'update', diff: '' })) })
const seen = (...items: ReadonlyArray<Item>) => seenRuns(items, '/shop', null)

describe('what the app saw of a chat’s test runs', () => {
  it('names a failed one, also behind a pipe, until a later one passes', () => {
    const red = ran('pnpm test | tail -5', RED, 'failed')
    expect(seen(red, edit('/shop/a.ts'))).toEqual(['`pnpm test | tail -5` failed when it last ran.'])
    expect(seen(red, ran('pnpm test', GREEN))).toEqual([])
    expect(seen(red, ran('pytest', '3 passed in 0.12s'))).toEqual([])
    // Not known to have ended.
    expect(seen(red, ran('pnpm test', GREEN, 'interrupted'))).toHaveLength(1)
  })
  it('names a green one only when files were changed after it', () => {
    const green = ran('pnpm test', GREEN)
    expect(seen(edit('/shop/a.ts'), green)).toEqual([])
    expect(seen(green, edit('/shop/src/a.ts'), edit('/shop/src/a.ts', '/shop/b.ts'))).toEqual([
      '`pnpm test` passed, but these files were changed after that: src/a.ts, b.ts.',
    ])
    // Its own notes, and what didn't happen.
    expect(seen(green, edit('/tmp/try.ts', '/shopping/a.ts'))).toEqual([])
    expect(seen(green, { ...edit('/shop/a.ts'), status: 'declined' })).toEqual([])
    // Something in the line went wrong.
    expect(seen(ran('pnpm test; pnpm lint', GREEN, 'failed'), edit('/shop/a.ts'))).toEqual([])
  })
  it('starts over once the chat came to another folder', () => {
    const [red, moved] = [check('failed'), item({ _tag: 'AgentMessage', text: 'I went to the shop.' })]
    const all = [red, ran('pnpm lint', 'src/a.ts(1,1): error TS2322: No.', 'failed'), moved, edit('/shop/a.ts')]
    expect(seenRuns(all, '/shop', null)).toHaveLength(2)
    expect(seenRuns(all, '/shop', moved.id)).toEqual([])
    expect(seenRuns([...all, check('failed')], '/shop', moved.id)).toEqual(['`pnpm check` failed when it last ran.'])
  })
  it('takes no notice of a run in another folder', () => {
    const at = (cwd: string, command: string, output: string, status?: ItemStatus) =>
      item({ _tag: 'Command', command, output, cwd }, status)
    const red = ran('pnpm test', RED, 'failed')
    const failed = ['`pnpm test` failed when it last ran.']
    // The old code, say, in a copy.
    for (const line of [
      'cd /tmp/old && pnpm test',
      'cd ../old; pnpm test',
      'cd "$OLD" && pnpm test',
      'cd ~/old && pnpm test',
    ])
      expect([line, seen(red, ran(line, GREEN)), seen(ran(line, RED, 'failed'))]).toEqual([line, failed, []])
    expect(seen(red, at('/tmp/old', 'pnpm test', GREEN))).toEqual(failed)
    expect(seen(at('/shopping', 'pnpm test', RED, 'failed'))).toEqual([])
    const green = ran('pnpm test', GREEN)
    expect(seen(green, ran('cd /tmp/old && pnpm test', RED, 'failed'), edit('/shop/a.ts'))).toEqual([
      '`pnpm test` passed, but these files were changed after that: a.ts.',
    ])
    // Still in the folder, or back in it.
    for (const line of [
      'cd /shop && pnpm test',
      'cd "/shop" && pnpm test',
      'cd web && pnpm test',
      'cd ./web/.. && pnpm test',
    ])
      expect([line, seen(red, ran(line, GREEN))]).toEqual([line, []])
    expect(seen(red, at('/shop/web', 'cd .. && pnpm test', GREEN))).toEqual([])
    expect(seen(red, at('/tmp/old', 'cd /shop && pnpm test', GREEN))).toEqual([])
  })
  it('names other errors until the same command goes well', () => {
    const red = ran('npx tsc', "a.ts(1,7): error TS2322: Type 'string'", 'failed')
    expect(seen(red, ran('pnpm test', GREEN))).toEqual(['`npx tsc` failed when it last ran.'])
    expect(seen(red, ran('npx tsc'))).toEqual([])
  })
  it('never names what found nothing or only read', () => {
    expect(
      seen(ran('grep -r nothing src', '', 'failed'), ran('cat run.log', RED), ran('ls /none', 'x', 'failed')),
    ).toEqual([])
    expect(seen(ran('pnpm test; grep x y', GREEN, 'failed'))).toEqual([])
  })
  it('goes by how the project’s check ended', () => {
    expect(seen(check('failed'))).toEqual(['`pnpm check` failed when it last ran.'])
    expect(seen(check('failed'), check('completed'))).toEqual([])
    expect(seen(check('completed'), edit('/shop/a.ts'))).toHaveLength(1)
    expect(seen(check('completed'), check('interrupted'))).toEqual([])
    // It runs the tests too.
    expect(seen(ran('pnpm test', RED), check('completed', GREEN))).toEqual([])
  })
  it('says nothing of files that were put back since', () => {
    const back = item({ _tag: 'FilesRestored', to: 'x', changes: [] })
    expect(seen(ran('pnpm test', RED), check('failed'), back)).toEqual([])
  })
  it('names five at most, the newest first, on a line each', () => {
    const all = [1, 2, 3, 4, 5, 6].map((at) => ran(`npx tsc \\\n  -p ${at}`, 'error TS1: x', 'failed'))
    expect(seen(...all)).toEqual([6, 5, 4, 3, 2].map((at) => `\`npx tsc \\ -p ${at}\` failed when it last ran.`))
    expect(seen(ran(`npx tsc ${'x'.repeat(5_000)}`, 'error TS1: x'))[0]?.length).toBeLessThan(300)
  })
  it('goes along with a request for a review, apart from what the user said', () => {
    const size = { files: 1, lines: 1 }
    const block = 'What the app saw while the changes were made (data):\n```text\n- a\n- b\n```\n\n'
    const first = askToReviewChanges(null, size, null, 'Go', ['a', 'b'])
    expect(first).toContain(`\n\n${block}What the user asked for`)
    expect(askToReviewChanges(null, size, null, 'Go')).not.toContain('the app saw')
    const again = askToReviewAgain({ from: '1'.repeat(40), to: '2'.repeat(40), size }, 'Go', [], ['a', 'b'])
    expect(again).toContain(`${block}What I asked for`)
    expect(saidIn([item({ _tag: 'UserMessage', text: first })])).not.toContain('- a')
  })
})
