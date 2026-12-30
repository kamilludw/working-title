import { describe, expect, it } from 'vitest'
import { finderFor } from '../src/renderer/finding.ts'
import { ItemId } from '../src/shared/domain.ts'
import { newestLine, printed } from '../src/shared/printed.ts'

describe('what a command printed', () => {
  it('has no codes', () => {
    expect(printed('\x1b[1;33mcommit\x1b[m a\x1b[0K\x1b[38:5:1mb\x1b[?25l')).toBe('commit ab')
    expect(printed('\x1b]0;title\x07a \x1b]8;;https://a.b\x1b\\link\x1b]8;;\x1b\\\x1b(B\x1b7\x1b=')).toBe('a link')
    const plain = 'a[32m, x[0]\n\tb'
    expect(printed(plain)).toBe(plain)
  })
  it('has none that is still being written either', () => {
    const line = 'ok \x1b[1;32mdone\x1b]8;;u\x07 now'
    const whole = printed(line)
    for (let at = 0; at <= line.length; at++) expect(whole.startsWith(printed(line.slice(0, at)))).toBe(true)
  })
  it('has the last state of a line that was written anew', () => {
    expect(printed('get\n 0%\r 50%\r100%\ndone')).toBe('get\n100%\ndone')
    expect(printed('a\r\nb\r\r\n\r\nc 1\rc 2\r')).toBe('a\nb\n\nc 2')
    expect(printed('Building…\r         \r\x1b[KDone')).toBe('Done')
  })
  it('has a newest line, which says something', () => {
    expect(newestLine('one\n  \x1b[32m✓ two (3)\x1b[m \n\n-----\n')).toBe('✓ two (3)')
    expect(newestLine('get\n 10%\r 50%')).toBe('50%')
    expect(newestLine('....\n\n')).toBe('')
    expect(newestLine(`${'x\n'.repeat(100_000)}the end`)).toBe('the end')
  })
  it('is what find looks in', () => {
    const output = '\x1b[31mred\x1b[m sun 1%\rred sun 2%'
    const item = {
      id: ItemId.make('a'),
      status: 'completed',
      content: { _tag: 'Command', command: 'x', output },
    } as const
    expect(finderFor('sun').lookIn([item]).count).toBe(1)
    const sent = { ...item, content: { _tag: 'UserMessage', text: output, by: 'check' } } as const
    const agent = { _tag: 'Subagent', name: '', prompt: '', steps: [output], result: '' } as const
    expect(finderFor('sun').lookIn([sent]).count).toBe(1)
    expect(finderFor('sun').lookIn([{ ...item, content: agent }]).count).toBe(1)
  })
})
