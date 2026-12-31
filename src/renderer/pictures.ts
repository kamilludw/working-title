import type { ImageId, Item } from '../shared/domain.ts'
import { beginsTurn } from '../shared/transcript.ts'

/** What the agent saw in these steps. */
const seenIn = (items: ReadonlyArray<Item>) =>
  items.flatMap(({ content }) => (content._tag === 'Tool' && content.images) || [])

export const lastPicture = (items: ReadonlyArray<Item>): ImageId | null => seenIn(items).at(-1) ?? null

/** All that the agent saw in the turn in which it saw this one. An image of a message is alone. */
export const picturesWith = (items: ReadonlyArray<Item>, id: ImageId): ReadonlyArray<ImageId> => {
  const at = items.findIndex((item) => seenIn([item]).includes(id))
  if (at < 0) return [id]
  const next = items.findIndex((item, index) => index > at && beginsTurn(item))
  return seenIn(items.slice(items.slice(0, at).findLastIndex(beginsTurn) + 1, next < 0 ? undefined : next))
}
