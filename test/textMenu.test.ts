import { assert, describe, it } from '@effect/vitest'
import { type Clicked, textMenuOf } from '../src/main/textMenu.ts'

const NOTHING: Clicked = {
  dictionarySuggestions: [],
  editFlags: { canCut: false, canCopy: false, canPaste: false },
  isEditable: false,
  linkURL: '',
  selectionText: '',
}
/** What the menu offers, and what choosing all of it does. */
const menuOf = (clicked: Partial<Clicked>) => {
  const done: Array<string> = []
  const items = textMenuOf(
    { ...NOTHING, ...clicked },
    {
      cut: () => done.push('cut'),
      copy: () => done.push('copy'),
      paste: () => done.push('paste'),
      replaceMisspelling: (word) => done.push(`mend ${word}`),
      copyLink: (url) => done.push(`link ${url}`),
    },
  )
  for (const { click } of items) (click as (() => void) | undefined)?.()
  return { labels: items.map(({ label, type }) => (type === 'separator' ? '-' : label)), done }
}

describe('right-click on text', () => {
  it('offers nothing where there is nothing to do', () => {
    assert.deepStrictEqual(menuOf({}).labels, [])
    assert.deepStrictEqual(menuOf({ selectionText: ' \n' }).labels, [])
    assert.deepStrictEqual(menuOf({ linkURL: 'app://ui/index.html#a' }).labels, [])
  })
  it('puts corrections above what can be done in a text field', () => {
    const { done, labels } = menuOf({
      isEditable: true,
      dictionarySuggestions: ['a', 'b', 'c', 'd', 'e', 'f'],
      selectionText: 'x',
      editFlags: { canCut: true, canCopy: true, canPaste: true },
    })
    assert.deepStrictEqual(labels, ['a', 'b', 'c', 'd', 'e', '-', 'Cut', 'Copy', 'Paste'])
    assert.deepStrictEqual(done, ['mend a', 'mend b', 'mend c', 'mend d', 'mend e', 'cut', 'copy', 'paste'])
  })
  it('leaves out what can’t be done', () => {
    const editFlags = { canCut: false, canCopy: false, canPaste: true }
    assert.deepStrictEqual(menuOf({ isEditable: true, editFlags }).labels, ['Paste'])
  })
  it('copies what is selected in a reply, and where a link goes', () => {
    const editFlags = { canCut: false, canCopy: true, canPaste: false }
    assert.deepStrictEqual(menuOf({ selectionText: 'word', editFlags }).labels, ['Copy'])
    const { done, labels } = menuOf({ selectionText: 'word', linkURL: 'https://a.b/c', editFlags })
    assert.deepStrictEqual(labels, ['Copy', 'Copy Link'])
    assert.deepStrictEqual(done, ['copy', 'link https://a.b/c'])
    assert.deepStrictEqual(menuOf({ linkURL: 'mailto:a@b.c' }).labels, ['Copy Link'])
  })
})
