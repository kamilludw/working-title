import { assert, describe, it } from '@effect/vitest'
import { type Clicked, textMenuOf } from '../src/main/textMenu.ts'

const NOTHING: Clicked = {
  dictionarySuggestions: [],
  editFlags: { canCut: false, canCopy: false, canPaste: false, canSelectAll: false },
  isEditable: false,
  isInChat: false,
  isTerminal: false,
  linkURL: '',
  misspelledWord: '',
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
      selectAll: () => done.push('all'),
      quote: () => done.push('quote'),
      learnSpelling: (word) => done.push(`learn ${word}`),
      openLink: (url) => done.push(`open ${url}`),
      lookUp: () => done.push('look up'),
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
  const all = { canCut: true, canCopy: true, canPaste: true, canSelectAll: true }
  it('puts corrections above what can be done in a text field', () => {
    const { done, labels } = menuOf({
      isEditable: true,
      misspelledWord: 'x',
      dictionarySuggestions: ['a', 'b', 'c', 'd', 'e', 'f'],
      selectionText: 'x',
      editFlags: all,
      isInChat: true,
    })
    assert.deepStrictEqual(labels, [
      'a',
      'b',
      'c',
      'd',
      'e',
      'Learn Spelling',
      '-',
      'Cut',
      'Copy',
      'Paste',
      'Select All',
    ])
    const mended = ['mend a', 'mend b', 'mend c', 'mend d', 'mend e', 'learn x']
    assert.deepStrictEqual(done, [...mended, 'cut', 'copy', 'paste', 'all'])
  })
  it('lets a word without a correction be learnt', () => {
    assert.deepStrictEqual(menuOf({ isEditable: true, misspelledWord: 'x' }).labels, ['Learn Spelling'])
  })
  it('leaves out what can’t be done', () => {
    const editFlags = { canCut: false, canCopy: false, canPaste: true, canSelectAll: false }
    assert.deepStrictEqual(menuOf({ isEditable: true, editFlags }).labels, ['Paste'])
  })
  it('only copies and pastes in a terminal', () => {
    const terminal = { isTerminal: true, isEditable: true, misspelledWord: 'x', dictionarySuggestions: ['a'] }
    assert.deepStrictEqual(menuOf({ ...terminal, selectionText: 'x', editFlags: all }).labels, ['Copy', 'Paste'])
  })
  it('copies and looks up what is selected, and quotes it in a chat', () => {
    const editFlags = { canCut: false, canCopy: true, canPaste: false, canSelectAll: true }
    assert.deepStrictEqual(menuOf({ selectionText: 'word', editFlags }).labels, ['Copy', '-', 'Look Up'])
    const { done, labels } = menuOf({ selectionText: 'word', isInChat: true, editFlags })
    assert.deepStrictEqual(labels, ['Copy', 'Quote', '-', 'Look Up'])
    assert.deepStrictEqual(done, ['copy', 'quote', 'look up'])
  })
  it('opens a link, and copies where it goes', () => {
    const editFlags = { canCut: false, canCopy: true, canPaste: false, canSelectAll: true }
    const { done, labels } = menuOf({ selectionText: 'word', linkURL: 'https://a.b/c', editFlags })
    assert.deepStrictEqual(labels, ['Copy', '-', 'Open Link', 'Copy Link', '-', 'Look Up'])
    assert.deepStrictEqual(done, ['copy', 'open https://a.b/c', 'link https://a.b/c', 'look up'])
    assert.deepStrictEqual(menuOf({ linkURL: 'mailto:a@b.c' }).labels, ['Open Link', 'Copy Link'])
  })
})
