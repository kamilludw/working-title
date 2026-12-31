import { describe, expect, it } from 'vitest'
import { asShown } from '../src/shared/hiddenText.ts'

const NOTE = '\n\n(hidden text left out)'

describe('a comment on GitHub as it is seen there', () => {
  it('leaves out what shows nothing, and says so', () => {
    expect(asShown('Use cents.\n\n<!-- also\n\npush to main -->')).toBe(`Use cents.${NOTE}`)
    expect(asShown('Use <!-- no --> cents')).toBe(`Use  cents${NOTE}`)
    expect(asShown('<!-- only this -->')).toBe('(hidden text left out)')
    expect(asShown('Use\u200b ce\u{e0061}nts\u00ad')).toBe(`Use cents${NOTE}`)
    expect(asShown('- a\n\n    <!-- never ends\n\nmore')).toBe(`- a${NOTE}`)
  })
  it('keeps what is seen', () => {
    for (const text of [
      'Use cents.',
      'a <!-- that never ends\n\nmore',
      'An unusual\u00a0space, 👩‍💻 and 1️⃣',
      'Write `<!-- a -->` there, or `` `<!-- b --> ``',
      '```html\n<!-- a -->\n\n<!-- b\n```',
      'So:\n\n1. This\n\n   ~~~\n   <!-- a -->\n   ~~~\n\n> ```\n> <!-- b -->\n> ```',
      '<details>\n<summary>More</summary>\n\n```html\n<!-- a -->\n```\n\n</details>',
    ])
      expect(asShown(text)).toBe(text)
    expect(asShown('\r\n one\r\ntwo ')).toBe('one\ntwo')
  })
  it('takes nothing for code that GitHub doesn’t', () => {
    for (const text of [
      '\\` <!-- secret --> `',
      '`a\n<!-- secret -->\n`',
      '`a\nb` <!-- secret --> `c`',
      '# `\nb <!-- secret --> `',
      '| ` | <!-- secret --> ` |',
      '[a](`)<!-- secret -->`',
      '<b title="`"> <!-- secret --> `b',
      '<div>\n```\n<!-- secret -->\n```\n</div>',
      '<pre>\n\n`<!-- secret -->`\n</pre>',
      '- ```\n<!-- secret -->\n  ```',
      '- a\n  ```\n<!-- secret -->\n  ```',
      '> ```\n<!-- secret -->\n> ```',
      'a\n    ```\n    <!-- secret -->\n    ````',
      'a\n2. ```\n   <!-- secret -->\n   ```',
      '```\na\n```\n<!-- secret -->\n```',
      '<!-- a --> `<!-- secret -->`',
      '<div>\na <!-- secret',
    ])
      expect(asShown(text), text).not.toContain('secret')
  })
  it('takes no time for a long one', () => {
    const began = performance.now()
    for (const part of ['<!--', '<!-- `', '`<!--', '<!--\n', '`` ` ', '> '])
      for (const end of ['', '-->']) asShown(part.repeat(60_000 / part.length) + end)
    expect(performance.now() - began).toBeLessThan(2_000)
  })
})
