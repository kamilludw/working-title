import { describe, expect, it } from 'vitest'
import { fill, namesIn, nextBlank } from '../src/shared/placeholders.ts'
import { BRANCH_PATTERN, branchFor, ticketFrom } from '../src/shared/ticket.ts'

describe('placeholders', () => {
  it('get their values at once, and stay blank without one', () => {
    const text = 'Fix {{ticket}} on {{ branch }}: {{what to check}} {{selection}}'
    expect(fill(text, { ticket: '$& {{branch}}', branch: 'main', selection: null })).toBe(
      'Fix $& {{branch}} on main: {{what to check}} {{selection}}',
    )
    expect(fill('{{constructor}} {{}} { {a}}', {})).toBe('{{constructor}} {{}} { {a}}')
    expect(namesIn(`${text} {{ticket}}`)).toEqual(['ticket', 'branch', 'what to check', 'selection'])
  })
  it('are gone through in order, round the ends', () => {
    const text = 'a {{one}} b {{two}}'
    const [one, two] = [
      { from: 2, to: 9 },
      { from: 12, to: 19 },
    ]
    expect(nextBlank(text, { from: 0, to: 0 })).toEqual(one)
    expect(nextBlank(text, one)).toEqual(two)
    expect(nextBlank(text, two)).toEqual(one)
    expect(nextBlank(text, one, -1)).toEqual(two)
    expect(nextBlank(text, two, -1)).toEqual(one)
    expect(nextBlank('none', { from: 0, to: 0 })).toBeNull()
  })
})

describe('tickets', () => {
  const read = (line: string) => {
    const { issue, key, words } = ticketFrom(line)
    return [key, words, issue]
  }
  it('are found in what the user writes', () => {
    expect(read(' ADPLAT-1234 ')).toEqual(['ADPLAT-1234', '', null])
    expect(ticketFrom('adplat-1234').ref).toBe('ADPLAT-1234')
    expect(read('ADPLAT-1234: Fix the price')).toEqual(['ADPLAT-1234', 'Fix the price', null])
    expect(read('Fix the price')).toEqual([null, 'Fix the price', null])
    expect(read('node-26 is slow')).toEqual([null, 'node-26 is slow', null])
  })
  it('are found in addresses', () => {
    expect(read('https://acme.atlassian.net/browse/ADPLAT-1234?focused=1')).toEqual(['ADPLAT-1234', '', null])
    expect(read('https://acme.atlassian.net/jira/boards/1?selectedIssue=ADPLAT-1')).toEqual(['ADPLAT-1', '', null])
    expect(read('https://linear.app/acme/issue/ENG-12/fix-the-price')).toEqual(['ENG-12', 'fix the price', null])
    const issue = 'https://github.com/acme/shop/issues/12'
    expect(read(`${issue}#issuecomment-3 with care`)).toEqual(['12', 'with care', issue])
    expect(read('https://github.com/acme/shop/issues/12/evil')).toEqual([null, '', null])
    expect(read('https://github.com/acme/shop/pull/12')).toEqual([null, '', null])
  })
  it('name their branch', () => {
    const name = (line: string, pattern = BRANCH_PATTERN) => branchFor(pattern, ticketFrom(line))
    expect(name('ADPLAT-1234 Fix the café’s price!')).toBe('ADPLAT-1234-fix-the-cafes-price')
    expect(name('ADPLAT-1234')).toBe('ADPLAT-1234')
    expect(name('ADPLAT-1234 Fix it', 'feature.{{ticket}}.{{slug}}')).toBe('feature.adplat-1234.fix-it')
    expect(name('Fix it', 'feature.{{TICKET}}.{{slug}}')).toBe('feature.fix-it')
    expect(name('!?')).toBe('work')
    expect(name('one two three four five six seven eight nine ten')).toBe('one-two-three-four-five-six-seven-eight')
    expect(name('x'.repeat(100))).toHaveLength(40)
  })
})
