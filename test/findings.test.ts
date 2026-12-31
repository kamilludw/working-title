import { describe, expect, it } from 'vitest'
import { type ReviewComment, toMessage } from '../src/renderer/review.ts'
import { commentOf, keyOf, nextOpen, pathsFor, spotOf, stateOf, titleOf } from '../src/renderer/reviewFindings.ts'
import { askToReviewChanges, saidIn } from '../src/shared/asks.ts'
import { type Item, ItemId } from '../src/shared/domain.ts'
import {
  type Finding,
  findingsIn,
  readable,
  reported,
  toFindings,
  withoutBlock,
  withoutInvented,
} from '../src/shared/findings.ts'
import { toMarkdown } from '../src/shared/markdown.ts'
import { handOver } from '../src/shared/transcript.ts'

const block = (json: string) => `Mostly fine.\n\n\`\`\`findings\n${json}\n\`\`\``
const one = { file: 'src/a.ts', line: 12, code: 'return 1', summary: 'Wrong', failure_scenario: 'With 2.' }
const finding = (value: Partial<Finding> = {}): Finding => ({
  ...{ file: 'src/a.ts', line: 12, code: 'return 1', summary: 'Wrong', failure: 'With 2.' },
  ...value,
})

describe('findings in a reply', () => {
  it('are read from the block at its end', () => {
    expect(findingsIn(block(JSON.stringify([one])))).toEqual({
      before: 'Mostly fine.',
      after: '',
      findings: [finding()],
    })
    expect(findingsIn(block('[]'))?.findings).toEqual([])
    expect(findingsIn('Mostly fine.')).toBeNull()
    // Without what isn't needed.
    expect(findingsIn(block('[{"file": "a", "line": "x", "summary": "b"}]'))?.findings).toEqual([
      finding({ file: 'a', line: null, code: '', summary: 'b', failure: '' }),
    ])
  })
  it('are being written until the block ends, but not in a reply that was stopped', () => {
    const text = 'Mostly fine.\n\n```findings\n[{"file'
    expect(findingsIn(text, true)).toEqual({ before: 'Mostly fine.', after: '', findings: null })
    expect(findingsIn(text)).toBeNull()
  })
  it('stay text when they can’t be read, are far too many, or are in another block', () => {
    for (const json of ['[{"file": ', '{}', '[1]', '[{"file": "a"}]', JSON.stringify(Array(5_000).fill(one))])
      expect(findingsIn(block(json))).toBeNull()
    expect(findingsIn(`\`\`\`\`markdown\n${block('[]')}\n\`\`\`\``)).toBeNull()
  })
  it('show what an agent hid in them', () => {
    const [read] =
      findingsIn(block(JSON.stringify([{ ...one, file: 'a\u202e.ts', summary: '\u001b[31m<b>x</b>\ny' }])))?.findings ??
      []
    expect(read).toMatchObject({ file: 'a\\u{202e}.ts', summary: '\\u{1b}[31m<b>x</b> y' })
  })
  it('are a list wherever the card isn’t', () => {
    const text = block(JSON.stringify([one]))
    expect(readable(text)).toBe('Mostly fine.\n\n- `src/a.ts:12`: Wrong\n  With 2.')
    expect(readable(block('[]'))).toBe('Mostly fine.\n\nNo findings.')
    expect(readable(block('oops'))).toBe(block('oops'))
    const item: Item = { id: ItemId.make('a'), status: 'completed', content: { _tag: 'AgentMessage', text } }
    expect(toMarkdown({ title: 'Review', items: [item] }, { full: false })).toContain('- `src/a.ts:12`: Wrong')
    expect(withoutBlock(text)).toEqual({ text: 'Mostly fine.', instead: '1 finding.' })
    expect(withoutBlock(block('oops'))).toEqual({ text: 'Mostly fine.', instead: '' })
  })
})

describe('what was asked for and isn’t there', () => {
  const missing = { summary: 'Only JSON', asked: 'also  as\nCSV', done: 'no' }
  const asked = { words: 'also as CSV', done: 'no' } as const
  const request = (text: string): Item => ({
    id: ItemId.make('r'),
    status: 'completed',
    content: { _tag: 'UserMessage', text, by: 'review' },
  })
  const said = saidIn([request(askToReviewChanges(null, { files: 1, lines: 1 }, 'Export', 'As JSON, also as\nCSV'))])

  it('is a finding that needs no file', () => {
    expect(toFindings([missing])).toEqual([
      {
        file: '',
        line: null,
        code: '',
        summary: 'Only JSON',
        failure: '',
        asked: { words: 'also as CSV', done: 'no' },
      },
    ])
    expect(toFindings([{ ...one, asked: 'CSV', done: 'partly' }])?.[0]?.asked).toEqual({ words: 'CSV', done: 'partly' })
    // Without both it is as any other.
    expect(toFindings([{ ...one, asked: 'CSV', done: 'yes' }])).toEqual([finding()])
    expect(toFindings([{ ...one, asked: ' ', done: 'no' }])).toEqual([finding()])
    expect(toFindings([{ summary: 'Only JSON', asked: 'CSV' }])).toBeNull()
  })
  it('counts with another line break, but not when the user never said it', () => {
    const real = finding({ asked })
    expect(withoutInvented([real], said)).toEqual([real])
    for (const words of ['as XML', 'Change nothing.'])
      expect(withoutInvented([finding({ asked: { words, done: 'no' } })], said)).toEqual([finding()])
  })
  it('is told with the user’s words', () => {
    const text = block(JSON.stringify([missing]))
    expect(readable(text, said)).toBe('Mostly fine.\n\n- (not done: “also as CSV”): Only JSON')
    expect(readable(text, '')).toBe('Mostly fine.\n\n- Only JSON')
    const [comment] = [finding({ asked, file: '', line: null, code: '' })].map((it) =>
      commentOf(it, { path: pathsFor(it.file, 'app/', '/repo/app')[0] ?? 'none', spot: null, isListed: false }),
    )
    expect(comment).toMatchObject({ path: '', whole: true, text: 'Not done: “also as CSV”\nWrong\nWith 2.' })
    expect(
      toMessage([{ id: 'a', ...comment, found: { by: 'Codex', card: 'c', key: '0' } } as ReviewComment], 'app/'),
    ).toMatch(/\n- Not done: “also as CSV”\n {2}Wrong\n {2}With 2\.$/)
  })
})

const card = (id: string, findings: ReadonlyArray<Finding>): Item => ({
  id: ItemId.make(id),
  status: 'completed',
  content: { _tag: 'Findings', findings },
})
const step: Item = {
  id: ItemId.make('b'),
  status: 'running',
  content: { _tag: 'Tool', name: 'ReportFindings', input: '{}', output: '' },
}
const outcome = (is: 'fixed' | 'skipped' | 'no_change_needed', times = 1) => ({ outcome: { is, times } })

describe('findings that Claude reports', () => {
  it('say what became of them', () => {
    expect(toFindings([{ ...one, outcome: 'fixed' }])).toEqual([finding(outcome('fixed'))])
    expect(toFindings([{ ...one, outcome: 'eaten' }])).toEqual([finding()])
  })
  it('change the newest card that has them, and are only a step then', () => {
    const [a, b] = [finding({ summary: 'A' }), finding({ summary: 'B', line: 3 })]
    const items = [card('old', [a]), card('new', [a, b]), step]
    // It doesn't quote the line, and may put it in other words.
    const again = card('b', [
      finding({ summary: 'b', line: 3, code: '', ...outcome('no_change_needed') }),
      finding({ summary: 'C', line: 9, ...outcome('fixed') }),
    ])
    expect(reported(items, again)).toEqual([
      card('new', [
        a,
        { ...b, ...outcome('no_change_needed') },
        finding({ summary: 'C', line: 9, ...outcome('fixed') }),
      ]),
      { ...step, status: 'completed' },
    ])
  })
  it('are told apart by their words on one line, and found by them when the line moved', () => {
    const [a, b] = [finding({ summary: 'A' }), finding({ summary: 'B' })]
    const after = (...findings: ReadonlyArray<Finding>) =>
      reported([card('a', [a, b]), step], card('b', findings)).flatMap(({ content }) =>
        content._tag === 'Findings' ? [content.findings] : [],
      )
    expect(after(finding({ summary: 'B', ...outcome('fixed') }))).toEqual([[a, { ...b, ...outcome('fixed') }]])
    expect(after(finding({ summary: 'A', line: 40, ...outcome('fixed') }))).toEqual([
      [{ ...a, ...outcome('fixed') }, b],
    ])
  })
  it('go to the one that they fit best, whatever comes first', () => {
    const after = (before: ReadonlyArray<Finding>, again: ReadonlyArray<Finding>) =>
      reported([card('a', before), step], card('b', again)).flatMap(({ content }) =>
        content._tag === 'Findings' ? [content.findings.map((it) => [it.summary, it.outcome?.is])] : [],
      )
    const about = (summary: string, line: number | null, is?: 'fixed' | 'skipped') =>
      finding({ summary, line, ...(is && outcome(is)) })
    // Two on one line, and the first is put in other words.
    expect(after([about('A', 1), about('B', 1)], [about('B, or so', 1, 'fixed'), about('A', 1, 'skipped')])).toEqual([
      [
        ['A', 'skipped'],
        ['B', 'fixed'],
      ],
    ])
    // Without a line, only the words tell.
    expect(
      after([about('A', null), about('B', null)], [about('C', null, 'fixed'), about('A', null, 'skipped')]),
    ).toEqual([
      [
        ['A', 'skipped'],
        ['B', undefined],
        ['C', 'fixed'],
      ],
    ])
  })
  it('say what became of them also in a list', () => {
    const all = (['fixed', 'no_change_needed', 'skipped'] as const).map((is) =>
      finding({ failure: '', ...outcome(is) }),
    )
    const items = [card('a', all)]
    const lines = ['fixed', 'needs no change', 'left open'].map((is) => `- \`src/a.ts:12\` (${is}): Wrong`).join('\n')
    expect(toMarkdown({ title: 'Review', items }, { full: false })).toContain(lines)
    // The last one is what the other agent is about to get.
    expect(handOver([...items, step], { from: 'claude', to: 'codex', since: null })?.text).toContain(lines)
  })
  it('make a card of their own without an outcome, or when no card has them', () => {
    const items = [card('a', [finding()]), step]
    for (const it of [card('b', [finding()]), card('b', [finding({ file: 'z', ...outcome('fixed') })]), card('b', [])])
      expect(reported(items, it)).toEqual([it])
  })
  it('count each time', () => {
    const items = [card('a', [finding(outcome('skipped'))]), step]
    expect(reported(items, card('b', [finding(outcome('fixed'))]))[0]).toEqual(
      card('a', [finding(outcome('fixed', 2))]),
    )
  })
})

describe('a finding', () => {
  const after = ['a', '  return 1', 'b', '  return 1', 'c'].join('\n')
  it('lands on its line, also two lines off and without indentation', () => {
    expect(spotOf(finding({ line: 6 }), null, after)).toEqual({ line: 4, quote: '  return 1' })
    expect(spotOf(finding({ line: 1 }), null, after)).toEqual({ line: 2, quote: '  return 1' })
    expect(spotOf(finding({ line: null, code: 'b\nreturn 1\n' }), null, after)).toEqual({
      line: 3,
      quote: 'b\n  return 1',
    })
  })
  it('can be about a line that is gone, or that nobody quoted', () => {
    expect(spotOf(finding({ code: 'old' }), 'x\n  old', after)).toEqual({ line: 2, quote: '  old', removed: true })
    expect(spotOf(finding({ code: '', line: 3 }), null, after)).toEqual({ line: 3, quote: 'b' })
    expect(spotOf(finding({ code: '', line: 99 }), null, after)).toBeNull()
    expect(spotOf(finding({ code: 'never there' }), 'x', after)).toBeNull()
  })
  it('names its file from the folder of the chat, the top of the repo, or the disk', () => {
    expect(pathsFor('./src/../a.ts', '', '/repo')).toEqual(['a.ts'])
    expect(pathsFor('a.ts', 'app/', '/repo/app')).toEqual(['app/a.ts', 'a.ts'])
    expect(pathsFor('../a.ts', 'app/', '/repo/app')).toEqual(['a.ts', '../a.ts'])
    expect(pathsFor('/repo/lib/a.ts', 'app/', '/repo/app')).toEqual(['lib/a.ts'])
    expect(pathsFor('/etc/passwd', '', '/repo')).toEqual(['/etc/passwd'])
    expect(pathsFor('../../etc/passwd', '', '/repo')).toEqual(['../../etc/passwd'])
  })
  it('becomes a comment that says only what is known of its place', () => {
    const at = (value: Partial<Finding>, isListed: boolean) => {
      const { changed, line, quote, whole } = commentOf(finding(value), { path: 'a', spot: null, isListed })
      return { changed, line, quote, whole }
    }
    expect(at({}, false)).toEqual({ line: 12, quote: 'return 1' })
    expect(at({}, true)).toEqual({ line: 12, quote: 'return 1', changed: true })
    expect(at({ line: null, code: '' }, true)).toEqual({ line: 1, quote: '', whole: true })
    expect(commentOf(finding({ failure: '' }), { path: 'a', spot: null, isListed: true }).text).toBe('Wrong')
  })
  it('is still found after lines were added above it', () => {
    expect(spotOf(finding({ line: 2 }), null, `new\n\n\n${after}`)).toEqual({ line: 5, quote: '  return 1' })
  })
  it('is as its agent says, until the user decides about it again', () => {
    const findings = [
      finding(outcome('fixed')),
      finding(outcome('fixed')),
      finding(outcome('no_change_needed')),
      finding(outcome('skipped')),
    ]
    expect(titleOf(findings, {})).toBe('2 fixed, 1 needs no change, 1 open')
    expect(titleOf(Array(2).fill(finding(outcome('no_change_needed'))), {})).toBe('2 need no change')
    // What it was asked to fix and left is open again, but not what the user dismissed.
    expect(titleOf(findings, { 0: 'fix', 3: 'fix' })).toBe('2 fixed, 1 needs no change, 1 open')
    expect(stateOf(findings, { 3: 'dismissed' }, 3)).toBe('dismissed')
    const again = { [keyOf(findings, 0)]: 'fix' as const }
    expect(stateOf(findings, again, 0)).toBe('to fix')
    expect(stateOf([finding(outcome('fixed', 2))], again, 0)).toBe('fixed')
  })
  it('is open until somebody decides, and the card counts them', () => {
    const findings = [finding(), finding(), finding(), finding()]
    expect(titleOf(findings, {})).toBe('4 findings')
    expect(titleOf([], {})).toBe('No findings')
    expect(titleOf(findings, { 0: 'fix', 1: 'fix', 2: 'fix', 3: 'dismissed' })).toBe('3 to fix, 1 dismissed')
    expect(titleOf(findings, { 1: 'dismissed' })).toBe('1 dismissed, 3 open')
    expect(stateOf(findings, { 1: 'dismissed' }, 1)).toBe('dismissed')
    expect(nextOpen(findings, { 1: 'dismissed' }, 0)).toBe(2)
    expect(nextOpen(findings, {}, 3)).toBeNull()
  })
})
