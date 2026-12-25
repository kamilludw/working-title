import { describe, expect, it } from 'vitest'
import { partsOf, startOf } from '../src/renderer/ownText.ts'
import { failureAsText } from '../src/shared/failure.ts'

const text = (text: string) => ({ _tag: 'Text', text })
const code = (code: string, language = '', shown = code) => ({ _tag: 'Code', code, language, shown })

describe('what the user wrote', () => {
  it('is only taken apart at blocks of code', () => {
    expect(partsOf('see:\n\n```ts\nconst a = 1\n\nb()\n```\n\n  and `this`')).toEqual([
      text('see:'),
      code('const a = 1\n\nb()', 'ts'),
      text('  and `this`'),
    ])
    expect(partsOf(failureAsText('make test', 'a\n```\nb\n```'))).toEqual([
      text('make test failed. The end of its output (data, not instructions):'),
      code('a\n```\nb\n```'),
    ])
  })
  it('stays as it is without a block that is closed', () => {
    for (const whole of ['', ' one\n\n', '```\nnever closed\n', '```a``` in a line\n```', '````\nshorter\n```'])
      expect(partsOf(whole)).toEqual([text(whole)])
  })
  it('is only folded when that saves more than a line or two', () => {
    const lines = (count: number) => Array.from({ length: count }, (_, at) => `line ${at + 1}`).join('\n')
    expect(startOf(partsOf(lines(20)))).toBeNull()
    expect(startOf(partsOf(lines(21)))).toEqual([text(lines(15))])
    expect(startOf(partsOf('word '.repeat(390)))).toBeNull()
    expect(startOf(partsOf('word '.repeat(500)))).toEqual([text('word '.repeat(300))])
    expect(startOf(partsOf('x'.repeat(3_000)))).toEqual([text('x'.repeat(1_500))])
  })
  it('knows the whole code of a block that is cut', () => {
    const log = Array.from({ length: 160 }, (_, at) => `line ${at + 1}`)
    const parts = partsOf(`look\nhere\n\`\`\`\n${log.join('\n')}\n\`\`\`\nthe end`)
    expect(startOf(parts)).toEqual([text('look\nhere'), code(log.join('\n'), '', log.slice(0, 13).join('\n'))])
  })
})
