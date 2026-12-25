import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import Markdown from 'react-markdown'
import { describe, expect, it } from 'vitest'
import { blocksOf } from '../src/renderer/blocks.ts'
import { FORMULA, lettersIn, markFormulas } from '../src/renderer/formulas.ts'

const text = (...lines: ReadonlyArray<string>) => lines.join('\n')

const html = (part: string) => renderToStaticMarkup(createElement(Markdown, null, part)).trim()

describe('formulas in a reply', () => {
  it('are marked in a line, a list and a table', () => {
    expect(markFormulas('Let \\(x_i\\) and \\( y \\) be.')).toBe(
      `Let \`${FORMULA}\\(x_i\\)\` and \`${FORMULA}\\( y \\)\` be.`,
    )
    expect(markFormulas('- \\(a\\)\n\n| \\(b\\) | c |')).toBe(
      `- \`${FORMULA}\\(a\\)\`\n\n| \`${FORMULA}\\(b\\)\` | c |`,
    )
  })
  it('are blocks where they have lines of their own', () => {
    expect(markFormulas(text('So:', '\\[', 'L', '=', 'x \\\\[4pt]', '', 'y', '\\]', 'Then'))).toBe(
      text('So:', '```math', '\\[', 'L', '=', 'x \\\\[4pt]', '', 'y', '\\]', '```', 'Then'),
    )
    expect(markFormulas('\\[ x = 1 \\]')).toBe(text('```math', '\\[ x = 1 \\]', '```'))
    expect(markFormulas(text('$$', 'x', '$$', '', '$$y$$'))).toBe(
      text('```math', '$$', 'x', '$$', '```', '', '```math', '$$y$$', '```'),
    )
  })
  it('can be in lists and quotes', () => {
    expect(markFormulas(text('1. \\[', '   x', '   \\]', '   So', '> \\[y\\]'))).toBe(
      text('1. ```math', '   \\[', '   x', '   \\]', '   ```', '   So', '> ```math', '> \\[y\\]', '> ```'),
    )
  })
  it('end at their first closing mark, with or without a full stop', () => {
    expect(markFormulas(text('\\[ x = 1 \\].', '', 'Then.', '', '\\[', 'y', '\\],', 'So **z**.'))).toBe(
      text(
        ...['```math', '\\[ x = 1 \\].', '```', '', 'Then.', ''],
        ...['```math', '\\[', 'y', '\\],', '```', 'So **z**.'],
      ),
    )
    expect(markFormulas(text('$$x$$ is the sum.', '', '$$y$$'))).toBe(
      text('$$x$$ is the sum.', '', '```math', '$$y$$', '```'),
    )
  })
  it('stay in their list or quote when their lines do not', () => {
    const list = html(markFormulas(text('1. Sum:', '   \\[', 'x = 1', '', '   \\]', '', 'Then **text**.', '', '- a')))
    expect(list).toContain('\\[\nx = 1\n\n\\]\n</code></pre>\n</li>')
    expect(list).toContain('<p>Then <strong>text</strong>.</p>')
    expect(markFormulas(text('> - \\[', '> x', '> > 0', 'y', '>   \\]'))).toBe(
      text('> - ```math', '>   \\[', '>   x', '>   > 0', '>   y', '>   \\]', '>   ```'),
    )
  })
  it('show what is written of them until they end', () => {
    const [block, ...others] = blocksOf(markFormulas(text('\\[', 'L', '', '=')))
    expect(block).toBe(text('```', '\\[', 'L', '', '='))
    expect(others).toEqual([])
    expect(markFormulas('Let \\(x_')).toBe('Let \\(x_')
  })
  it('are cut into blocks that give the same as the whole, at every letter', () => {
    const written =
      'So \\(a\\):\n\\[\nL\n\n=\n- b\n\\]\n\n1. \\[ x \\]\n\n   \\[\n\n   y\n   \\]\n\nThen\n\n$$\nz\n$$\n\nEnd'
    for (let length = 1; length <= written.length; length++) {
      const marked = markFormulas(written.slice(0, length))
      expect(blocksOf(marked).map(html).filter(Boolean).join('\n')).toBe(html(marked))
    }
  })
  it.each([
    ['in code', '`\\(x\\)` and ``a ` \\(x\\)``'],
    ['in a block of code', text('```tex', '\\[', 'x', '\\]', '\\(x\\)', '```')],
    ['in a block of code in a list', text('- ~~~', '  \\[x\\]', '  ~~~')],
    ['in a diff of Markdown', text('```diff', '- ```', '\\[x\\]', '```')],
    ['as brackets in a text', '\\[WIP\\] Done, \\[a\\](b)'],
    ['as notes', text('\\[1\\] Smith', '\\[2\\] Jones, see \\[1\\]')],
    ['in the address of a link', '[a](https://x.org/A_\\(b\\)) and [c](<src/\\(d e\\)/f.ts>)'],
    ['with a backslash of its own', '\\\\(x\\\\)'],
    ['as prices and variables', 'From $5 to $6, `echo $$`, $$ or $$'],
    ['with code before its end', text('\\[ x', '```', '\\]', '```')],
  ])('are none %s', (_, written) => {
    expect(markFormulas(written)).toBe(written)
  })
})

it('letters in a style are letters of their own', () => {
  expect(lettersIn('double-struck', 'RAz1')).toBe('ℝ𝔸𝕫𝟙')
  expect(lettersIn('bold', 'vA12∇')).toBe('𝐯𝐀𝟏𝟐∇')
  expect(lettersIn('script', 'O')).toBe('𝓞')
  expect(lettersIn('normal', 'sin')).toBe('sin')
})
