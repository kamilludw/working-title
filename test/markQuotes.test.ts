import { assert, describe, it } from '@effect/vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import Markdown from 'react-markdown'
import { addressAt, markQuotes } from '../src/renderer/markQuotes.ts'
import { pluginsFor } from '../src/renderer/parsing.ts'

/** What each link of an agent's words is opened at. */
const quotesIn = (markdown: string) => {
  const quotes: Array<unknown> = []
  renderToStaticMarkup(
    createElement(
      Markdown,
      {
        remarkPlugins: pluginsFor({ keepsLines: true, ticketAddress: undefined }),
        components: {
          a: ({ node }) => {
            quotes.push(node?.properties.dataQuote ?? null)
            return null
          },
        },
      },
      markdown,
    ),
  )
  return quotes
}
const DOCS = '[Permissions](https://a.example/docs)'

describe('a source', () => {
  it('opens at the longest quotation of its sentence, or else at the longest code', () => {
    for (const [markdown, quote] of [
      [`The docs say “the most specific rule wins” (${DOCS}).`, 'the most specific rule wins'],
      [`The docs say "the most specific rule wins" (${DOCS}).`, 'the most specific rule wins'],
      [
        `“One two three” and “one two three four” in ${DOCS}, with \`a.much.longer.name.of.code\`.`,
        'one two three four',
      ],
      [`“Set **\`a.b\`** to\n true” is not on one line in ${DOCS}.`, null],
      [`“Set **\`a.b\`** to true” is in ${DOCS}.`, 'Set a.b to true'],
      [`Set \`allow\` or \`permissions.deny\`, see ${DOCS}.`, 'permissions.deny'],
      [`Set \`allow\` as in “the rule”, see ${DOCS}.`, null],
      [`See ${DOCS}.`, null],
      ['[“The most specific rule wins”](https://a.example/docs)', 'The most specific rule wins'],
      // What ends the quotation may not be on the page.
      [`“The most specific rule wins.” (${DOCS})`, 'The most specific rule wins'],
      [`“The most specific rule wins.” ${DOCS}`, 'The most specific rule wins'],
      [`It is “the most specific rule”. (${DOCS})`, 'the most specific rule'],
      ['It is `rules.first.wins`: https://a.example/docs?a=1.', 'rules.first.wins'],
      ['It is `rules.first.wins` in [the docs][1].\n\n[1]: https://a.example/docs', 'rules.first.wins'],
      [`A 5" and a 6" screen are in ${DOCS}.`, null],
    ] as const)
      assert.deepStrictEqual(quotesIn(markdown), [quote], markdown)
  })
  it('takes none from another sentence or line', () => {
    for (const markdown of [
      `“The most specific rule wins.” That is what ${DOCS} say.`,
      `He said “the most specific rule wins”. See ${DOCS}.`,
      `See ${DOCS}. It says “the most specific rule wins”.`,
      `- “The most specific rule wins”\n- ${DOCS}`,
      `“The most specific rule wins”\n${DOCS}`,
    ])
      assert.deepStrictEqual(quotesIn(markdown), [null], markdown)
  })
  it('shares its sentence with another', () => {
    const quote = 'the most specific rule wins'
    assert.deepStrictEqual(quotesIn(`Both ${DOCS} and ${DOCS} say “${quote}”. So does ${DOCS}.`), [quote, quote, null])
  })
  it('has an address of its own at those words, unless it leads to a place already', () => {
    assert.strictEqual(
      addressAt('https://a.example/docs?a=1', 'well-known, a & b “ü”'),
      'https://a.example/docs?a=1#:~:text=well%2Dknown%2C%20a%20%26%20b%20%E2%80%9C%C3%BC%E2%80%9D',
    )
    assert.isNull(addressAt('https://a.example/docs#rules', 'the rule'))
    assert.isNull(addressAt('mailto:a@a.example', 'the rule'))
  })
  it('takes no longer in a huge paragraph', () => {
    const start = performance.now()
    for (const value of ['“a b c', '"a b c', 'a. ', '“a b c” ', '. '.repeat(3)]) {
      const text = { type: 'text', value: value.repeat(50_000) }
      markQuotes()({ type: 'paragraph', children: [text, { type: 'link', children: [] }] })
    }
    assert.isBelow(performance.now() - start, 1_000)
  })
})
