import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { describe, expect, it } from 'vitest'
import { limitMarkdown } from '../src/renderer/limitMarkdown.ts'

const html = (text: string, limited = true) =>
  renderToStaticMarkup(
    createElement(Markdown, { remarkPlugins: [remarkGfm, ...(limited ? [limitMarkdown] : [])], children: text }),
  )
const count = (text: string, part: string) => text.split(part).length - 1

describe('Markdown that would become a huge page', () => {
  it('keeps what is nested too deep as it was written', () => {
    const drawn = html(`${'>'.repeat(3_000)} hi\n\nAfter`)
    expect(count(drawn, '<blockquote>')).toBe(100)
    expect(drawn).toContain('&gt; hi')
    expect(drawn).toContain('<p>After</p>')
  })
  it('doesn’t fill up a table that is nearly empty', () => {
    const drawn = html(`${'|a'.repeat(300)}|\n${'|-'.repeat(300)}|\n${'|\n'.repeat(3_000)}`)
    expect(count(drawn, '<th>')).toBe(300)
    expect(drawn.length).toBeLessThan(100_000)
  })
  it('leaves the rest alone', () => {
    const text = `| a | b | c |\n|:-:|---|--:|\n| 1 |\n| 1 | 2 | 3 |\n\n${'> '.repeat(20)}deep\n\n- a\n  - b\n    1. *c **d***`
    expect(html(text)).toBe(html(text, false))
  })
})
