import { describe, expect, it } from 'vitest'
import { commentOf, nextOpen, pathsFor, spotOf, stateOf, titleOf } from '../src/renderer/reviewFindings.ts'
import { type Item, ItemId } from '../src/shared/domain.ts'
import { type Finding, findingsIn, readable, withoutBlock } from '../src/shared/findings.ts'
import { toMarkdown } from '../src/shared/markdown.ts'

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
