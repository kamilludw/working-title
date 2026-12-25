import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { describe, expect, it } from 'vitest'
import { wholeRows } from '../src/renderer/wholeRows.ts'

/** The cells of the last row. */
const cells = (table: string) => {
  const html = renderToStaticMarkup(createElement(Markdown, { remarkPlugins: [remarkGfm, wholeRows], children: table }))
  const [row = ''] = html.split('<tr>').slice(-1)
  return [...row.matchAll(/<t[dh]>(.*?)<\/t[dh]>/gs)].map(([, cell]) => cell)
}
const HEAD = '| Field | Type | Meaning |\n|---|---|---|\n'

describe('a table row with more cells than the header', () => {
  it('has a | in code as text', () => {
    const whole = ['<code>name</code>', '<code>string | null</code>', 'Shown in <strong>the</strong> list']
    expect(cells(`${HEAD}| \`name\` | \`string | null\` | Shown in **the** list |`)).toEqual(whole)
    expect(cells(`${HEAD}\`name\`|\`string | null\`|Shown in **the** list`)).toEqual(whole)
    expect(cells(`${HEAD}| a | \`b \\| c | d\` | e |`)).toEqual(['a', '<code>b | c | d</code>', 'e'])
    expect(cells(`- x\n\n  > ${HEAD.replace('\n', '\n  > ')}  > | a | \`b | c\` | d |`)).toEqual([
      'a',
      '<code>b | c</code>',
      'd',
    ])
  })
  it('has what is still left over in its last cell', () => {
    expect(cells(`${HEAD}| a | b | *c* | d | \`e | f\` |`)).toEqual(['a', 'b', '<em>c</em> | d | <code>e | f</code>'])
    expect(cells(`${HEAD}| a | b | c | |`)).toEqual(['a', 'b', 'c'])
  })
  it('keeps its links and footnotes that are defined elsewhere', () => {
    expect(cells(`${HEAD}| [x][1] | \`a | b\` | c |\n\n[1]: https://e.x`)[0]).toBe('<a href="https://e.x">x</a>')
    expect(cells(`> [1]: https://e.x\n\n${HEAD}| [x][1] | \`a | b\` | c |`)[0]).toBe('<a href="https://e.x">x</a>')
    expect(cells(`${HEAD}| a[^1] | \`a | b\` | c |\n\n[^1]: foot`)[0]).toContain('href="#user-content-fn-1"')
  })
  it('leaves the others alone', () => {
    expect(cells(`${HEAD}| a \` | b | c \` |`)).toEqual(['a `', 'b', 'c `'])
    expect(cells(`${HEAD}| a |`)).toEqual(['a', '', ''])
  })
})
