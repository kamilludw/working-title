import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { InlineCode } from '../src/renderer/InlineCode.tsx'

const drawn = (text: string) =>
  renderToStaticMarkup(createElement(InlineCode, { text })).replace(/<code[^>]*>(.*?)<\/code>/g, '[$1]')

it('shows as code what is between two backticks, and the rest as it was typed', () => {
  expect(drawn('No code, but *stars*')).toBe('No code, but *stars*')
  expect(drawn('`limit` or `max`?')).toBe('[limit] or [max]?')
  expect(drawn('Is `limit` a `number?')).toBe('Is [limit] a `number?')
  expect(drawn('An empty `` pair, ``two`` and ```\nthree\n```')).toBe('An empty `` pair, ``two`` and ```\nthree\n```')
  expect(drawn('One ` here\nand ` there')).toBe('One ` here\nand ` there')
})
