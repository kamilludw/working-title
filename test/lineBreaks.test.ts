import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { describe, expect, it } from 'vitest'
import { keepLines } from '../src/renderer/keepLines.ts'
import { lineBreaks } from '../src/renderer/lineBreaks.ts'
import { textOfHtml } from '../src/renderer/pullRequests.ts'

const html = (text: string, ...more: ReadonlyArray<typeof keepLines>) =>
  renderToStaticMarkup(createElement(Markdown, { remarkPlugins: [remarkGfm, lineBreaks, ...more], children: text }))

describe('a <br>', () => {
  it('breaks the line, also in tables and lists', () => {
    expect(html('| a |\n|---|\n| • b<br>• c<BR />d |')).toContain('<td>• b<br/>\n• c<br/>\nd</td>')
    expect(html('- a<br/>b')).toContain('<li>a<br/>\nb</li>')
  })
  it('breaks it once where a new line follows', () => {
    for (const text of ['a<br>\nb', 'a<br> \nb']) {
      expect(html(text)).toBe('<p>a<br/>\nb</p>')
      expect(html(text, keepLines)).toBe('<p>a<br/>\nb</p>')
    }
  })
  it('does so in a pull request too', () => {
    expect(html('a<br>b', textOfHtml)).toBe('<p>a<br/>\nb</p>')
  })
  it('stays in code, and where there is no line to break', () => {
    expect(html('`a<br>b`')).toBe('<p><code>a&lt;br&gt;b</code></p>')
    expect(html('a\n\n<br>\n\nb')).toContain('&lt;br&gt;')
  })
  it('leaves other tags as they were written', () => {
    expect(html('a <b>c</b>')).toBe('<p>a &lt;b&gt;c&lt;/b&gt;</p>')
  })
})
