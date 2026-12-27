import { RegistryContext } from '@effect/atom-react'
import { AtomRegistry } from 'effect/reactivity'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { finderFor } from '../src/renderer/finding.ts'
import { Prose } from '../src/renderer/Prose.tsx'
import { ticketAddressesAtom } from '../src/renderer/TicketLink.tsx'
import { type Item, ItemId } from '../src/shared/domain.ts'

/** What must hold for a reply, whatever Markdown it is made of: no word is lost, and find counts what is on the page. */

// It needs a window.
vi.mock('../src/renderer/Diagram.tsx', () => ({ Diagram: ({ code }: { code: string }) => code }))
const registry = AtomRegistry.make({ initialValues: [[ticketAddressesAtom, {}]] })

/** `W` is a word that no other piece has. */
const PIECES = [
  '\n¦\n¦\n\n¦\n\n¦\n\n¦ ¦W¦W ¦W ¦**¦_¦`W` ¦~~W~~¦W<br>¦&amp;¦- ¦1. ¦> ¦# ¦- [x] ¦---\n¦é¦👩‍👩‍👧',
  '\n\n| W | W |\n|---|---|\n¦\n\n| W | W |\n|---|---|\n| W | `W|W` | W\n¦| W | W |\n¦| `W|W` | W |\n¦|W¦W|W¦|',
  '`src/W.ts:12`¦`[W](W)`¦src/W.ts¦[W](https://a.example/W)¦[W](/w/src/W.ts:3 "W")¦![W](W.png)¦[](W)',
  '[a[W]b](file:///w/W)¦[W](javascript:W)¦\n\n[W]: W\n[W]: W "W"\n\n',
  '\n\n```\n[W](W)\n```\n¦\n\n- > ~~~W\n  > [W](W)\n  > ~~~\n\n¦\n\n```ts\n\n[W](W)\n```\n',
  '\n\n```md\n[W](W)\n```ts\nW\n```\n```\n',
].flatMap((some) => some.split('¦'))
const random = (seed: number) => {
  let state = (seed * 2_654_435_761) >>> 0 || 1
  return (below: number) => {
    state ^= state << 13
    state ^= state >>> 17
    state = (state ^ (state << 5)) >>> 0
    return state % below
  }
}
const make = (seed: number) => {
  const next = random(seed)
  return Array.from({ length: 2 + next(14) }, (_, at) => PIECES[next(PIECES.length)]?.replaceAll('W', `w${at}q`) ?? '')
}
const draw = (text: string) =>
  renderToStaticMarkup(
    createElement(RegistryContext, { value: registry }, createElement(Prose, { text, keepsLines: true })),
  )
const count = (text: string, word: string) => text.split(word).length - 1
const problemWith = (text: string) => {
  const html = draw(text)
  const page = html.replace(/<(\w+) data-repeated="true".*?<\/\1>/gs, '').replace(/<(?:"[^"]*"|[^>"])*>/g, '')
  const item: Item = { id: ItemId.make('a'), status: 'completed', content: { _tag: 'AgentMessage', text } }
  for (const word of new Set(text.match(/w\d+q/g))) {
    // The language of a block isn't shown.
    if (!html.includes(word) && !text.includes(`~~~${word}`)) return `${word} is lost`
    const [found, shown] = [finderFor(word).lookIn([item]).count, count(page, word)]
    if (found !== shown) return `${word} is there ${shown} times, but found ${found}`
  }
  return null
}

it('shows every word of a reply, and finds it as often as it is there', () => {
  const from = Number(process.env.SEED ?? 1)
  for (let seed = from; seed < from + Number(process.env.RUNS ?? 2_000); seed++) {
    let pieces = make(seed)
    if (problemWith(pieces.join('')) === null) continue
    // The fewest that still fail.
    for (let at = 0; at < pieces.length; ) {
      const fewer = pieces.toSpliced(at, 1)
      if (problemWith(fewer.join('')) === null) at++
      else [pieces, at] = [fewer, 0]
    }
    const text = pieces.join('')
    expect.fail(`Seed ${seed}: ${problemWith(text)} in ${JSON.stringify(text)}`)
  }
})

it('draws a long text full of brackets at once, with its links', () => {
  const list = Array.from({ length: 500 }, (_, id) => ({
    id,
    tags: ['a', 'b'],
    price: 1.5,
    at: `https://a.example/${id}`,
  }))
  const text = JSON.stringify(list, null, 2)
  draw(text)
  const start = process.cpuUsage()
  expect(count(draw(text), '<a href="https://a.example/')).toBe(500)
  // Generous, and in processor time, for a busy machine: it takes about 100 ms, and took over a second.
  expect(process.cpuUsage(start).user / 1000).toBeLessThan(500)
})

it('has every address as a link in a long text of short paragraphs', () => {
  const text = `<p>\n\nOpen http://localhost:3000/*a*/b\n\n${'Some words.\n\n'.repeat(2_000)}`
  expect(draw(text)).toContain('<a href="http://localhost:3000/*a*/b"')
})

it('shows what looks like the address of a link that isn’t there', () => {
  const [log, link, comment] = [
    '[Error]: no such file\n[Warning]: old',
    'See [docs].\n\n[docs]: https://a.example',
    '[//]: # (hidden)',
  ]
  expect(draw(`It says:\n\n${log}`)).toContain('<p>[Error]: no such file<br/>\n[Warning]: old</p>')
  expect(draw(link)).toBe(
    '<div class="prose"><p>See <a href="https://a.example" title="https://a.example" target="_blank" rel="noreferrer">docs</a>.</p></div>',
  )
  expect(draw(comment)).not.toContain('hidden')
})

it('looks for no paths with spaces in a formula', () => {
  expect(draw('So \\(\\mathbb{E}[X](t, a.b)\\) is small.')).not.toContain('&lt;')
})

it('takes no escaped parentheses in an address with spaces for a formula', () => {
  const html = draw('[a](/w/My work \\(2\\)/a.ts) and \\(x\\)')
  expect(html).toContain('title="/w/My work (2)/a.ts"')
  expect(html).toContain('<code>\\(x\\)</code>')
})
