import { expect, it } from 'vitest'
import { formatted } from '../src/renderer/formatted.ts'

const TICKETS = 'https://tickets.example/browse/{{TICKET}}'

it('gives other apps what the Markdown means', () => {
  expect(
    formatted(
      '**Fixed** in [#412](https://example.com/pull/412), see SHOP-12.\n- [x] Tests pass\n- [ ] Merged',
      TICKETS,
    ).replaceAll('\n', ''),
  ).toBe(
    '<p><strong>Fixed</strong> in <a href="https://example.com/pull/412">#412</a>, see <a href="https://tickets.example/browse/SHOP-12">SHOP-12</a>.</p>' +
      '<ul><li>☑ Tests pass</li><li>☐ Merged</li></ul>',
  )
  expect(formatted('See SHOP-12.', undefined)).toBe('<p>See SHOP-12.</p>')
})
it('keeps GitHub from reading its tables', () => {
  expect(formatted('| a | b |\n|---|---|\n| 1 | `x` |', undefined)).toMatch(
    /^<table data-paste-markdown-skip=""><thead>.*<td><code>x<\/code><\/td>/s,
  )
})
it('has no link to a file, and none that only the app could open', () => {
  expect(formatted('[a.ts](/w/src/a.ts:3), [b](docs/b.md), [c](file:///w/c), [d](</w/my d.ts>)', undefined)).toBe(
    '<p>a.ts, b, c, d</p>',
  )
  expect(formatted('[**x**](javascript:alert(1)) <b>y</b>', undefined)).toBe(
    '<p><strong>x</strong> &lt;b&gt;y&lt;/b&gt;</p>',
  )
})
it('makes a link of a picture on the web, and text of any other', () => {
  expect(formatted('![shot](https://x.dev/a.png) ![](https://x.dev/b.png) ![local](a.png) ![](a.png)', undefined)).toBe(
    '<p><a href="https://x.dev/a.png">shot</a> <a href="https://x.dev/b.png">https://x.dev/b.png</a> local a.png</p>',
  )
  expect(formatted('[![build](https://x.dev/a.svg)](https://ci.dev)', undefined)).toBe(
    '<p><a href="https://ci.dev">build</a></p>',
  )
})
it('leaves out the way back from a footnote', () => {
  expect(formatted('a[^1]\n\n[^1]: The note.', undefined)).toMatch(/<p>The note\. <\/p>/)
})
it('leaves formulas and diagrams as they were written, and lines as lines', () => {
  expect(formatted('\\(x^2\\) is\na square', undefined)).toBe('<p><code>\\(x^2\\)</code> is<br/>\na square</p>')
  expect(formatted('\\[\nx^2\n\\]', undefined)).toBe('<pre><code>\\[\nx^2\n\\]\n</code></pre>')
  expect(formatted('```mermaid\na-->b\n```', undefined)).toBe('<pre><code>a--&gt;b\n</code></pre>')
})
