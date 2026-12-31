import type { Item } from '../shared/domain.ts'

/** For every agent, also without the app's tools. */
export const REPLIES_INTRO = `When your message ends with a question that the user has to answer before the work can go on, add one last line after it with one to three short replies, the best first, as the user would type them, in their language: \`<replies>Yes, open the PR | No, leave it on the branch</replies>\`. The app shows them as buttons, and a click sends one word for word. Write your answer and the question in full all the same. Not after a mere offer at the end of finished work, and never ask something only for this.`

const MOST = 3
/** Blocks, also one that is still being written, and code in a line. */
const CODE =
  /^[ \t>]*(`{3,}|~{3,})[^\n`]*(?:$(?![\s\S])|\n[\s\S]*?(?:^[ \t>]*\1[`~]*[ \t]*$|$(?![\s\S])))|(?<!`)(`+)(?!`)[^\n]*?(?<!`)\2(?!`)/gm
/** Up to an empty line, and not for ever: more than that is no list of short replies. */
const INSIDE = String.raw`(?:(?!</?replies>|\n[ \t]*\n)[\s\S]){0,1000}`
const START = '<(?:r(?:e(?:p(?:l(?:i(?:es?)?)?)?)?)?)?'
/** With text after it in the same line, it is one that the agent only writes about. */
const TAG = new RegExp(`<replies>(${INSIDE})</replies>[ \\t]*(?=\\n|$)`, 'g')
/** What the end of a text may turn out to be. */
const PERHAPS = new RegExp(`${START}$|<replies>${INSIDE}(?:</replies>[ \\t]*)?$`, 'g')
/** The same once nothing more comes: after a sentence, so not where the agent writes about it. */
const CUT_OFF = new RegExp(`(?<=(?:^|\\n|[.?!:]["”’)*_]*)[ \\t]*)(?:${START}|<replies>${INSIDE})$`)

/** As long as the text, with an `x` for each character of its code. */
export const withoutCode = (text: string) => text.replace(CODE, (code) => code.replace(/[^\n]/g, 'x'))
const tagsIn = (text: string, from = 0) =>
  [...text.matchAll(TAG)].flatMap(({ 0: { length }, index }) =>
    index < from ? [] : [{ from: index, to: index + length }],
  )
const without = (text: string, parts: ReadonlyArray<{ readonly from: number; readonly to: number }>, from = 0) =>
  parts.map(({ from: end }, at) => text.slice(parts[at - 1]?.to ?? from, end)).join('') +
  text.slice(parts.at(-1)?.to ?? from)

/** An answer without the line that offers replies, and those. */
export const takeReplies = (text: string): { readonly text: string; readonly replies: ReadonlyArray<string> } => {
  if (!text.includes('<')) return { text, replies: [] }
  const bare = withoutCode(text)
  const tags = tagsIn(bare)
  const cutOff = CUT_OFF.exec(bare)
  const parts = cutOff ? [...tags, { from: cutOff.index, to: text.length }] : tags
  if (parts.length === 0) return { text, replies: [] }
  const last = tags.at(-1)
  const inside = last ? text.slice(last.from, last.to).trimEnd().slice('<replies>'.length, -'</replies>'.length) : ''
  const said = inside.split(/[|\n]/).flatMap((reply) => reply.trim() || [])
  return { text: without(text, parts).trimEnd(), replies: [...new Set(said)].slice(0, MOST) }
}

/** What of the text that comes may be shown after what is `shown` already. The rest may yet be that line. */
export const holdBack = (before: string, coming: string): { readonly shown: string; readonly held: string } => {
  if (!coming.includes('<')) return { shown: coming, held: '' }
  const text = before + coming
  const bare = withoutCode(text)
  PERHAPS.lastIndex = before.length
  const at = PERHAPS.exec(bare)?.index ?? text.length
  const tags = tagsIn(bare, before.length).filter(({ to }) => to <= at)
  return { shown: without(text.slice(0, at), tags, before.length), held: text.slice(at) }
}

/** For a conversation from elsewhere: whoever goes on with it isn't asked again. */
export const withoutReplies = (item: Item): Item => {
  const { content } = item
  if (content._tag !== 'AgentMessage' && content._tag !== 'Proposal') return item
  const { replies: _, ...rest } = { replies: null, ...content }
  return { ...item, content: { ...rest, text: takeReplies(content.text).text } }
}
