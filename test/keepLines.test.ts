import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { describe, expect, it } from 'vitest'
import { keepLines } from '../src/renderer/keepLines.ts'
import { linkTickets } from '../src/renderer/linkTickets.ts'

const html = (text: string, ...more: ReadonlyArray<typeof keepLines>) =>
  renderToStaticMarkup(createElement(Markdown, { remarkPlugins: [remarkGfm, ...more], children: text }))

describe('lines of a reply', () => {
  it('stay lines, also in a quote and in bold', () => {
    expect(html('Title: a\nRisk: `low`\nTested: yes', keepLines)).toBe(
      '<p>Title: a<br/>\nRisk: <code>low</code><br/>\nTested: yes</p>',
    )
    expect(html('> one\n> two', keepLines)).toContain('one<br/>\ntwo')
    expect(html('**one\ntwo**', keepLines)).toBe('<p><strong>one<br/>\ntwo</strong></p>')
  })
  it('end once where the text itself has a break', () => {
    for (const text of ['one  \ntwo', 'one\\\ntwo', 'one \ntwo'])
      expect(html(text, keepLines)).toBe('<p>one<br/>\ntwo</p>')
  })
  it('leave code, tables and lists alone', () => {
    const text =
      '```ts\na\n\nb\n```\n\n    c\n    d\n\nIt is `e\nf`.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- one\n  more\n  - two\n    more\n\n1. a\n\n   b\n   c\n\n# Title\n\nThe end'
    expect(html(text, keepLines)).toBe(html(text))
  })
  it('can have tickets', () => {
    const withTickets = () => linkTickets('https://jira.example/browse/{{TICKET}}')
    const drawn = html('See AB-1\nand AB-2', keepLines, withTickets)
    expect(drawn).toContain('AB-1</a><br/>\nand <a')
  })
})
