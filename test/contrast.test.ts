import { readFileSync } from 'node:fs'
import { assert, describe, it } from '@effect/vitest'

const css = readFileSync('src/renderer/style.css', 'utf8')
const tokens = new Map(
  [...css.matchAll(/--([\w-]+): light-dark\((#\w{6}), (#\w{6})\)/g)].map(([, name = '', light = '', dark = '']) => [
    name,
    { light, dark },
  ]),
)

/** As WCAG defines it. */
const luminance = (colour: string) => {
  const [red = 0, green = 0, blue = 0] = [1, 3, 5].map((at) => {
    const part = Number.parseInt(colour.slice(at, at + 2), 16) / 255
    return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue
}
const contrast = (one: string, other: string) => {
  const [dark = 0, light = 0] = [luminance(one), luminance(other)].sort((a, b) => a - b)
  return (light + 0.05) / (dark + 0.05)
}

const TEXT = ['text', 'muted', 'accent', 'warn', 'bad', 'good']
const CODE = ['code-keyword', 'code-string', 'code-value', 'code-type']
const PAIRS = [
  // `line` is also behind what is selected.
  ...TEXT.flatMap((text) => ['bg', 'panel', 'line'].map((behind) => [text, behind] as const)),
  ...CODE.flatMap((text) => ['bg', 'panel'].map((behind) => [text, behind] as const)),
  // On buttons.
  ['bg', 'accent'] as const,
]

describe('text can be read', () => {
  for (const mode of ['light', 'dark'] as const)
    it(`in ${mode} mode`, () => {
      const colour = (name: string) => {
        const token = tokens.get(name)
        assert.isDefined(token, name)
        return token?.[mode] ?? ''
      }
      const poor = PAIRS.map(
        ([text, behind]) => [`${text} on ${behind}`, contrast(colour(text), colour(behind))] as const,
      ).filter(([, ratio]) => ratio < 4.5)
      assert.deepStrictEqual(poor, [])
    })
})
