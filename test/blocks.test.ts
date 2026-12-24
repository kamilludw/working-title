import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { describe, expect, it } from 'vitest'
import { blocksOf } from '../src/renderer/blocks.ts'

const html = (text: string) =>
  renderToStaticMarkup(createElement(Markdown, { remarkPlugins: [remarkGfm], children: text })).trim()

const SAMPLES: Readonly<Record<string, string>> = {
  reply:
    'Done. **Two** files changed.\n\n## What\n\n- `a.ts`: sums\n- `b.ts`\n\n  with more\n\n**Next**, run it:\n\n```sh\npnpm test\n\npnpm lint\n```\n\nThen `x`.\n\n1. One\n\n2. Two\n   - in\n\n     deep\n\nLast.',
  code: '```ts\nconst a = 1\n\nText in code\n\n# not a heading\n``\n````\n\nAfter\n\n~~~\n```\n\nStill\n~~~\n\nEnd',
  codeInList:
    '- ```\n  a\n\n  b\n  ```\n\nText\n\n```\nc\n\nd\n```\n\n1. x\n  ```\n  y\n\nz\n\n```\n\nw\n\n- ~~~\n  open\n\nText\n\n```\n\ncode\n\nmore\n```',
  quotes: '> a\n\nb\n\n> ```\n> c\n\nd\n\n```\ne\n\nf\n```\n\n> g\nlazy\n\nh',
  tables: '| a | b |\n|---|---|\n| 1 | 2 |\n\nText\n\na | b\n-|-\n1 | 2\nnot | that\n\nEnd',
  headings: 'Title\n===\n\nSub\n---\n\nText\n***\n\n***\n\n#tag\n\n# Real\nText',
  indented: '    code\n\n    more\n\nText\n\n- a\n\n      code\n\nText\n\n\ttab\n\nEnd',
  definitions: 'See [x] and[^1].\n\nText\n\n[x]: https://example.com\n\nMore\n\n[^1]: A note\n\n    goes on\n\nEnd',
  html: 'Text\n\n<!-- a\n\nb -->\n\nText\n\n<pre>\n\nc\n\n</pre>\n\n<div>\n\nd\n\n</div>\n\n- <!-- e\n\nf\n\n-->\n\ng',
  loose: 'a  \nb\n\n\n\nc\\\nd\n \t\ne\n\n- [ ] f\n- [x] g\n\n+ h\n\n* i\n\n**j**\n\n* * *\n\nk\r\n\r\nl',
}

describe('a text in blocks', () => {
  it.each(Object.entries(SAMPLES))('is the same as in one piece, at every letter: %s', (_, sample) => {
    for (let length = 1; length <= sample.length; length++) {
      const text = sample.slice(0, length)
      const blocks = blocksOf(text)
      expect(blocks.join('')).toBe(text)
      expect(blocks.map(html).filter(Boolean).join('\n'), JSON.stringify(blocks)).toBe(html(text))
    }
  })
  it('is the same as in one piece, whatever comes together', () => {
    // Always the same ones.
    let seed = 7
    const random = (below: number) => {
      seed = (seed * 48_271) % 2_147_483_647
      return seed % below
    }
    const lines = ['', '', '', 'a', '**b**', '- c', '  d', '1. e', '   f', '> g', '```', '  ```', '- ```', '> ~~~']
    const more = ['~~~', '# h', '    i', '| j |', '|---|', '---', '`k`', '<b>', '````', '\tl', '* m', '   ~~~', '```n']
    const all = [...lines, ...more]
    for (let round = 0; round < 3_000; round++) {
      const text = Array.from({ length: 3 + random(12) }, () => all[random(all.length)]).join('\n')
      expect(blocksOf(text).map(html).filter(Boolean).join('\n'), JSON.stringify(blocksOf(text))).toBe(html(text))
    }
  })
  it('only grows at its end', () => {
    const before = blocksOf(SAMPLES.reply ?? '')
    expect(before.length).toBeGreaterThan(5)
    expect(blocksOf(`${SAMPLES.reply} More`).slice(0, -1)).toEqual(before.slice(0, -1))
  })
})
