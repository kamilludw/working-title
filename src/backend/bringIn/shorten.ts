import { type Item, ItemId } from '../../shared/domain.ts'

const MOST_ITEMS = 500
/** As JSON. */
const MOST_TEXT = 2_000_000

/** The end of a conversation, from a message of the user on. Says so when there was more, or when `isPart` says that. */
export const shorten = (items: ReadonlyArray<Item>, agent: string, isPart = false): ReadonlyArray<Item> => {
  let from = items.length
  let size = 0
  for (const item of items.slice(-MOST_ITEMS).reverse()) {
    size += JSON.stringify(item).length
    if (size > MOST_TEXT && from < items.length) break
    from--
  }
  if (from > 0) {
    const said = items.findIndex(({ content }, index) => index >= from && content._tag === 'UserMessage')
    if (said > 0) from = said
  }
  if (from === 0 && !isPart) return items
  const text = `Earlier messages are left out here. ${agent} still has them.`
  return [{ id: ItemId.make('left-out'), status: 'completed', content: { _tag: 'Notice', text } }, ...items.slice(from)]
}
