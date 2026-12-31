import { expect, it } from 'vitest'
import { lastPicture, picturesWith } from '../src/renderer/pictures.ts'
import { ImageId, type Item, type ItemContent, ItemId } from '../src/shared/domain.ts'

const image = (at: number) => ImageId.make(`${String(at).padStart(36, '0')}.png`)
const item = (content: ItemContent): Item => ({ id: ItemId.make('a'), status: 'completed', content })
const asks = (...images: ReadonlyArray<ImageId>) => item({ _tag: 'UserMessage', text: 'Go', images })
const during = item({ _tag: 'UserMessage', text: 'Also', during: true })
const looks = (...images: ReadonlyArray<ImageId>) => item({ _tag: 'Tool', name: 'look', input: '', output: '', images })
const runs = item({ _tag: 'Command', command: 'ls', output: '' })

it('the last picture of some steps is the one that shows on their line', () => {
  expect(lastPicture([looks(image(1), image(2)), looks(image(3)), runs])).toBe(image(3))
  expect(lastPicture([runs, looks()])).toBeNull()
})

it('a picture is among all that the agent saw in its turn', () => {
  const items = [
    looks(image(0)),
    asks(image(9)),
    looks(image(1)),
    during,
    looks(image(2), image(3)),
    asks(),
    looks(image(4)),
  ]
  expect(picturesWith(items, image(2))).toEqual([1, 2, 3].map(image))
  expect(picturesWith(items, image(0))).toEqual([image(0)])
  expect(picturesWith(items, image(4))).toEqual([image(4)])
  // Of a message.
  expect(picturesWith(items, image(9))).toEqual([image(9)])
})
