import { describe, expect, it } from 'vitest'
import { canShorten, chosenIn, cutTo, numberedText, piecesOf, wordsIn } from '../src/shared/shorter.ts'

const all = (text: string) => piecesOf(text).map((_, at) => at)
/** Leaves the pieces that begin so. */
const keep = (text: string, ...begins: ReadonlyArray<string>) =>
  cutTo(
    text,
    [...piecesOf(text).entries()].flatMap(([at, piece]) =>
      begins.some((begin) => piece.text.startsWith(begin)) ? [at] : [],
    ),
  )
const sentences = (text: string) => piecesOf(text).map(({ text }) => text)

describe('an answer in pieces', () => {
  it('has whole sentences, and none ends in code, a link, bold text or an abbreviation', () => {
    expect(
      sentences('It ran `a. B` twice. **All good.** Rows, e.g. Mine, are in. See [the docs. Now](https://a.b/c. D).'),
    ).toEqual([
      'It ran `a. B` twice.',
      '**All good.**',
      'Rows, e.g. Mine, are in.',
      'See [the docs. Now](https://a.b/c. D).',
    ])
    expect(sentences('One that goes\non. Another.')).toEqual(['One that goes\non.', 'Another.'])
  })
  it('has bullets with what goes on in them, rows of tables and blocks of code', () => {
    expect(
      sentences(
        '# Done\n- one\n  goes on. And on.\n- two\n\n| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n\n```sh\nls. A\n\nls\n```',
      ),
    ).toEqual([
      ...['# Done', '- one\n  goes on. And on.', '- two', '| a | b |\n|---|---|', '| 1 | 2 |', '| 3 | 4 |'],
      '```sh\nls. A\n\nls\n```',
    ])
  })
})

describe('a shorter answer', () => {
  it('says once where something is missing', () => {
    const text = 'One. Two. Three.\n\nFour.\n\nFive. Six. Seven?\n'
    expect(keep(text, 'One', 'Two')).toBe('One. Two. …\n\nSeven?\n')
    expect(keep(text, 'Six')).toBe('…\n\nSix. Seven?\n')
    expect(keep(text, 'One', 'Five')).toBe('One. …\n\nFive. … Seven?\n')
    expect(keep('- a\n- b\n- c\n- d', '- a', '- d')).toBe('- a\n- …\n- d')
    expect(keep('| a |\n|---|\n| 1 |\n| 2 |\n| 3 |', '| 2')).toBe('| a |\n|---|\n| … |\n| 2 |\n| … |')
  })
  it('leaves each line of a numbered list its number', () => {
    expect(keep('1. a\n2. b\n3. c\n4. d', '1', '4')).toBe('1. a\n2. …\n3. …\n4. d')
  })
  it('keeps code, questions to the user, and what these stand in', () => {
    const text = 'A.\n\n1. Run it:\n\n   ```sh\n   ls\n   ```\n2. Then rest.\n\n- Should I go on?\n- Fine.'
    expect(keep(text)).toBe('…\n\n1. Run it:\n\n   ```sh\n   ls\n   ```\n2. …\n\n- Should I go on?\n- …')
    expect(keep('- a\n  - b\n- c\n  - d', '- d')).toBe('- …\n- c\n  - d')
  })
  it('keeps the choices below a question', () => {
    const options = 'Should I use A or B? Both work.\n\n- A: fast.\n  - Loses the order.\n- B: slow.'
    expect(keep(`One. Two.\n\n${options}\n\nThree.`, 'One')).toBe(`One. …\n\n${options}\n\n…`)
    expect(keep('Which one? These:\n1. a\n2. b\n\nOne.')).toBe('Which one? These:\n1. a\n2. b\n\n…')
    const table = 'Which one?\n\n| a |\n|---|\n| 1 |\n| 2 |'
    expect(keep(`${table}\n\nOne.`)).toBe(`${table}\n\n…`)
    expect(keep('- Which one?\n  - a\n  - b\n- c')).toBe('- Which one?\n  - a\n  - b\n- …')
    expect(keep('Which one?\n\nOne.\n\n- a\n- b')).toBe('Which one?\n\n…')
  })
  it('drops a heading or the head of a table with nothing left below it', () => {
    const text = '# A\n\nOne.\n\n## B\n\nTwo.\n\n## C\n\n| a |\n|---|\n| 1 |\n\n# D\n\nThree.'
    expect(keep(text, 'Two')).toBe('# A\n\n…\n\n## B\n\nTwo.\n\n…')
    expect(keep(text, 'Three')).toBe('…\n\n# D\n\nThree.')
  })
  it('says nothing of it in a block of Markdown, which never goes as a whole', () => {
    const block = '```markdown\nHi Ann. It works.\nBye.\n\n- one\n- two\n```'
    expect(keep(`Here:\n\n${block}\n\nDone.`, 'It', '- two')).toBe('…\n\n```markdown\nIt works.\n\n- two\n```\n\n…')
    expect(keep(`Here:\n\n${block}`, 'Here')).toBe(`Here:\n\n${block}`)
    expect(keep('````md\nOne. Two.\n\n```sh\nls\n```\n````', 'Two')).toBe('````md\nTwo.\n\n```sh\nls\n```\n````')
  })
  it('has only what was there, in its order, whatever is cut from whatever text', () => {
    const PARTS = [
      ...[
        'One is. Two `a. B`. Three?',
        'A line\nand more. End.',
        '# Head',
        '- a\n- b\n  - c. d\n- e?',
        '1. a\n\n   in a\n2. b',
      ],
      ...[
        '| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |',
        '```ts\nx. Y\n\n# no\n```',
        '> q. Q\n> r',
        '```md\nHi. You.\n\n# H\n\nBye.\n```',
      ],
      ...[
        '---',
        '$$\na. B\n$$',
        '<b>x. Y</b>',
        '[a]: https://b.c',
        'Title\n===',
        '  Set in. More.',
        '- ```\n  x\n  ```',
        '~~~\nopen',
      ],
    ]
    let seed = 7
    const random = (below: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
      return Math.floor((seed / 2_147_483_648) * below)
    }
    for (let round = 0; round < 3_000; round++) {
      const text = Array.from({ length: 1 + random(6) }, () => PARTS[random(PARTS.length)]).join(
        ['\n\n', '\n', '\n\n\n'][random(3)],
      )
      expect(cutTo(text, all(text))).toBe(text)
      const chosen = all(text).filter(() => random(3) === 0)
      let from = 0
      const shorter = cutTo(text, chosen)
      for (const words of shorter.replace(/\d+[.)] …|[-*+|>] …(?: \|)?|…/g, ' ').split(/\s+/)) {
        const at = text.indexOf(words, from)
        expect(at, `${words} in ${JSON.stringify(shorter)} of ${JSON.stringify(text)}`).toBeGreaterThanOrEqual(0)
        from = at + words.length
      }
      for (const at of chosen) expect(shorter).toContain(piecesOf(text)[at]?.text)
    }
  })
})

describe('what an agent chooses', () => {
  const text = `Rows are in. ${'It went well so far. '.repeat(20)}Should I go on?`
  it('sees a number before each piece that could go', () => {
    expect(numberedText('One. Two?\n\n```\nx\n```\n\nThree.', null)).toBe(
      '[0] One. Two?\n\n```\nx\n```\n\n[3] Three.\n',
    )
    expect(numberedText('One. Two. Three.', [0, 2])).toBe('[0] One. [2] Three.\n')
  })
  it('names them by number, also from one to another', () => {
    expect(chosenIn('0, 3-5', text, null)).toEqual([0, 3, 4, 5])
    expect(chosenIn('[0] [2]–[3]', text, null)).toEqual([0, 2, 3])
    // Not one that went before.
    expect(chosenIn('0, 1, 2', text, [0, 2, 3])).toEqual([0, 2])
  })
  it('chose nothing with words, with other numbers, or with all of them', () => {
    for (const answer of ['Keep 1 and 2.', '', '900', '0-900']) expect(chosenIn(answer, text, null)).toBeNull()
  })
  it('is only asked where there is enough to cut', () => {
    expect(canShorten(text)).toBe(true)
    expect(canShorten('One. Two. Three.')).toBe(false)
    expect(canShorten(text, [0])).toBe(false)
    expect(canShorten(`\`\`\`\n${'x '.repeat(100)}\n\`\`\``)).toBe(false)
    expect(wordsIn('One, … two - `three`')).toBe(3)
  })
})
