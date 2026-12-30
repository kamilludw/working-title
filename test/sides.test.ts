import { describe, expect, it } from 'vitest'
import { nameSides } from '../src/shared/sides.ts'

describe('the names of compared models', () => {
  it('have the effort only where the model is the same, and a number where that is too', () => {
    const [opus, sonnet] = ['Opus', 'Sonnet']
    expect(nameSides([opus, sonnet].map((model) => ({ model, effort: 'high' })))).toEqual(['Opus', 'Sonnet'])
    expect(
      nameSides([
        { model: opus, effort: 'low' },
        { model: opus, effort: 'high' },
        { model: sonnet, effort: 'low' },
        { model: opus, effort: 'high' },
      ]),
    ).toEqual(['Opus low', 'Opus high', 'Sonnet', 'Opus high 2'])
    expect(nameSides([opus, opus].map((model) => ({ model, effort: null })))).toEqual(['Opus', 'Opus 2'])
  })
})
