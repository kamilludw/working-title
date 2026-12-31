import type { Options } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { markFormulas } from './formulas.ts'
import { keepLines } from './keepLines.ts'
import { limitMarkdown } from './limitMarkdown.ts'
import { lineBreaks } from './lineBreaks.ts'
import { linkTickets } from './linkTickets.ts'
import { loneDefinitions } from './loneDefinitions.ts'
import { markQuotes } from './markQuotes.ts'
import { markSpacedPaths } from './spacedPaths.ts'
import { wholeRows } from './wholeRows.ts'
import { widenFences } from './widenFences.ts'

// The others go through all that is left.
const plugins = [remarkGfm, limitMarkdown, wholeRows, lineBreaks]
/**
 * The parser looks back at each word for a `[` that is still open, which takes seconds in a long paragraph, such as JSON
 * without a fence. Without that, addresses are only made links once it is parsed: `_` in one can then be Markdown.
 */
const LONG = 20_000
export const hasLongParagraph = (text: string) =>
  text.length > LONG && text.split(/\n\s*\n/).some(({ length }) => length > LONG)
export function lateAddresses(this: { readonly data: () => object }) {
  const data: { micromarkExtensions?: Array<object> } = this.data()
  data.micromarkExtensions ??= []
  data.micromarkExtensions.push({ disable: { null: ['wwwAutolink', 'protocolAutolink', 'emailAutolink'] } })
}
export type Plugins = NonNullable<Options['remarkPlugins']>
export const pluginsFor = (how: {
  readonly keepsLines: boolean
  readonly plugins?: Plugins | undefined
  /** Where the tickets are whose keys become links. */
  readonly ticketAddress: string | undefined
}): Plugins => [
  ...plugins,
  ...(how.keepsLines ? [loneDefinitions, keepLines, markQuotes] : []),
  ...(how.plugins ?? []),
  ...(how.ticketAddress === undefined ? [] : [[linkTickets, how.ticketAddress] as [typeof linkTickets, string]]),
]
/** An agent's Markdown with its slips mended. Formulas first: they are code then, and no path is looked for in one. */
export const mended = (text: string) => markSpacedPaths(markFormulas(widenFences(text)))
