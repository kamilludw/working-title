/** Where Claude cuts off the index of its memory (tried with 2.1.358). It counts characters, not bytes. */
const MOST = { lines: 200, characters: 25_000 }
const NEARLY = 0.9
const TIDY = 0.7

export interface IndexSize {
  readonly lines: number
  readonly characters: number
  /** How many lines at the end agents don't see. */
  readonly unseen: number
}

/** Null for one that says nothing. */
export const sizeOf = (index: string): IndexSize | null => {
  const text = index.trim()
  if (text === '') return null
  const lines = text.split('\n')
  let end = -1
  const cut = lines.slice(0, MOST.lines).findIndex((line) => {
    end += line.length + 1
    return end > MOST.characters
  })
  const seen = cut === -1 ? Math.min(lines.length, MOST.lines) : cut
  return { lines: lines.length, characters: text.length, unseen: lines.length - seen }
}

const number = new Intl.NumberFormat('en-GB')
const lastLines = (unseen: number) => (unseen === 1 ? 'last line' : `last ${number.format(unseen)} lines`)

/** What the user is warned of. Null while there is room. */
export const fullness = ({ characters, lines, unseen }: IndexSize) => {
  if (unseen > 0) return `Agents don’t see its ${lastLines(unseen)}`
  const near = (
    [
      ['lines', lines],
      ['characters', characters],
    ] as const
  ).find(([what, size]) => size >= MOST[what] * NEARLY)
  return near ? `Nearly full: ${number.format(near[1])} of ${number.format(MOST[near[0]])} ${near[0]}` : null
}

const UNSEEN = 'Agents don’t see the '
/** For a new chat, when some lines are cut off. */
export const unseenNotice = (size: IndexSize | null) =>
  size === null || size.unseen === 0
    ? null
    : `${UNSEEN}${lastLines(size.unseen)} of this project’s memory. Tidy it up on the project’s page.`
export const isUnseenNotice = (text: string) => text.startsWith(UNSEEN)

/** After so long without being opened, a note is pointed out. */
export const UNOPENED_DAYS = 30

/** Asks an agent to make room. `unopened` are files. */
export const askToTidy = ({ characters, lines }: IndexSize, unopened: ReadonlyArray<string>) =>
  `MEMORY.md, the index of this project’s memory, has ${number.format(lines)} lines and ${number.format(characters)} characters. Agents only see the first ${MOST.lines} lines or ${number.format(MOST.characters)} characters. Bring it under ${MOST.lines * TIDY} lines and ${number.format(MOST.characters * TIDY)} characters: join lines about the same thing, and move those about finished work to one note, finished.md, with one line for it in the index. Keep every line about how I like to work. Delete no note. Then tell me what you joined and moved.` +
  (unopened.length > 0
    ? ` No chat in the app has opened these in ${UNOPENED_DAYS} days: ${unopened.join(', ')}. That is only a hint: the line in the index may have been enough.`
    : '')
