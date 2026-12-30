import { AtomRegistry } from 'effect/reactivity'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  addToDraftAtom,
  commandInBoxAtom,
  draftAtom,
  draftImagesAtom,
  putBackAtom,
  setAsideAtom,
} from '../src/renderer/ui.ts'
import { ImageId, ThreadId } from '../src/shared/domain.ts'

beforeEach(() => vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} }))
afterEach(() => vi.unstubAllGlobals())

const id = ThreadId.make('t')
const image = ImageId.make('00000000-0000-0000-0000-000000000000.png')
const setup = (text: string) => {
  const registry = AtomRegistry.make()
  registry.set(draftAtom(id), text)
  return {
    registry,
    offer: (line: string) => registry.set(commandInBoxAtom, { id, line, isOffered: true }),
    putBack: (line: string) => registry.set(commandInBoxAtom, { id, line, isOffered: false }),
    add: (text: string) => registry.set(addToDraftAtom, { id, text }),
    type: (text: string) => registry.set(draftAtom(id), text),
    box: () => registry.get(draftAtom(id)),
    aside: () => registry.get(setAsideAtom(id)).map(({ text }) => text),
  }
}

describe('a command that is put in the message box', () => {
  it('takes the place of another offered one, and keeps the draft', () => {
    const { aside, box, offer } = setup('my draft')
    offer('one')
    offer('two')
    expect([box(), aside()]).toEqual(['! two', ['my draft']])
  })
  it('keeps a command that the user typed, changed, or tried to run', () => {
    const { aside, box, offer, putBack, type } = setup('! typed')
    offer('one')
    type('! one --more')
    offer('two')
    type('! next')
    putBack('failed')
    offer('three')
    expect([box(), aside()]).toEqual(['! three', ['! typed', '! one --more', '! next', '! failed']])
  })
  it('keeps an image beside a command', () => {
    const { offer, registry } = setup('')
    offer('one')
    registry.set(draftImagesAtom(id), [image])
    offer('two')
    expect(registry.get(draftImagesAtom(id))).toEqual([])
    expect(registry.get(setAsideAtom(id))).toEqual([{ text: '! one', images: [image] }])
  })
})

describe('a message that is put back in the message box', () => {
  const message = { text: 'later', images: [image] }
  it('takes the place of a command', () => {
    const { aside, box, registry } = setup('! typed')
    registry.set(putBackAtom, { id, message })
    expect([box(), registry.get(draftImagesAtom(id)), aside()]).toEqual(['later', [image], ['! typed']])
  })
  it('goes above what was typed meanwhile', () => {
    const { aside, box, registry } = setup('next')
    registry.set(putBackAtom, { id, message })
    expect([box(), registry.get(draftImagesAtom(id)), aside()]).toEqual(['later\n\nnext', [image], []])
  })
})

describe('what is added to the message box for the agent', () => {
  it('never becomes part of a command that is there', () => {
    const { add, aside, box, offer } = setup('! typed')
    add('CI said `rm -rf x`')
    add('and more')
    expect([box(), aside()]).toEqual(['CI said `rm -rf x`\n\nand more\n\n', ['! typed']])
    offer('one')
    add('Fix it')
    expect([box(), aside().length]).toEqual(['Fix it\n\n', 2])
  })
  it('goes below a message', () => {
    const { add, aside, box } = setup('Do this')
    add('x')
    expect([box(), aside()]).toEqual(['Do this\n\nx\n\n', []])
  })
})
