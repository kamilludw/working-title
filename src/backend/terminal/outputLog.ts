import type { TerminalEvent } from '../../shared/rpc/terminal.ts'

type Logged = Exclude<TerminalEvent, { readonly _tag: 'Restarted' | 'Live' }>
/** From `start` up to `end`, in characters since the first one ever. */
type Entry = { readonly event: Logged; readonly start: number; readonly end: number }

export interface Reader {
  /** Null when there is nothing new. */
  readonly next: () => TerminalEvent | null
  /** How many characters are waiting for it. */
  readonly unread: () => number
}

/** What anything but output counts for. */
const EVENT_LENGTH = 64
/** Programs may write a few characters at a time, and every entry takes memory of its own. */
const MAX_ENTRY = 16 * 1024
const MAX_OUTPUT = 64 * 1024

/** Modes that programs switch on once, say the alternate screen, and rely on from then on. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: terminals are controlled by them.
const MODE = /\x1b\[\?([\d;]+)([hl])/g

/**
 * Remembers about the last `limit` characters of a terminal, with the sizes they were written for: replayed at another
 * width, a shell's prompts would end up in the wrong places.
 */
export const makeOutputLog = (limit: number, initial: { readonly cols: number; readonly rows: number }) => {
  let entries: Array<Entry> = []
  let end = 0
  /** Where the oldest entry starts, and what was the case there. */
  let start = 0
  let size = initial
  const modes = new Map<string, string>()
  let wasRead = false

  const forget = () => {
    const kept = entries.findIndex((entry) => end - entry.end < limit)
    let text = ''
    for (const { event } of entries.slice(0, kept)) {
      if (event._tag === 'Resized') size = event
      if (event._tag === 'Output') text += event.data
    }
    for (const [, numbers = '', on = ''] of text.matchAll(MODE))
      for (const number of numbers.split(';')) modes.set(number, on)
    entries = entries.slice(kept)
    start = entries[0]?.start ?? end
  }
  /** The index of the entry that contains a position. */
  const find = (position: number) => {
    let [low, high] = [0, entries.length]
    while (low < high) {
      const middle = (low + high) >> 1
      if ((entries[middle]?.end ?? 0) <= position) low = middle + 1
      else high = middle
    }
    return low
  }

  return {
    add: (event: Logged) => {
      const last = entries.at(-1)
      if (event._tag === 'Output' && last?.event._tag === 'Output' && last.end - last.start < MAX_ENTRY) {
        end += event.data.length
        const data = last.event.data + event.data
        entries[entries.length - 1] = { event: { _tag: 'Output', data }, start: last.start, end }
      } else {
        const from = end
        end += event._tag === 'Output' ? event.data.length : EVENT_LENGTH
        entries.push({ event, start: from, end })
      }
      // Not every time, because it copies all entries.
      if (end - start > limit * 1.25) forget()
    },
    /** What was printed, as far as it is remembered. */
    text: () => entries.map(({ event }) => (event._tag === 'Output' ? event.data : '')).join(''),
    reader: (): Reader => {
      let at = -1
      /** Where the replay ends. Null once it has. */
      let replayUntil: number | null = null
      let prefix = ''
      let cutLine = false

      const restart = (): TerminalEvent => {
        at = start
        // Nobody has answered yet what the program may have asked the screen, so to the first reader all of it is new.
        replayUntil = wasRead ? end : start
        wasRead = true
        cutLine = start > 0
        prefix = [...modes].map(([number, on]) => `\x1b[?${number}${on}`).join('')
        return { _tag: 'Restarted', cols: size.cols, rows: size.rows }
      }
      const output = () => {
        let data = ''
        for (let index = find(at); data.length < MAX_OUTPUT; index++) {
          const entry = entries[index]
          if (entry?.event._tag !== 'Output' || at === replayUntil) break
          data += entry.event.data.slice(at - entry.start, (replayUntil ?? entry.end) - entry.start)
          at = Math.min(entry.end, replayUntil ?? entry.end)
        }
        if (cutLine) {
          // What is left of a line may start in the middle of a control sequence.
          const line = data.indexOf('\n') + 1
          prefix += data.slice(0, line).match(MODE)?.join('') ?? ''
          data = data.slice(line)
          cutLine = false
        }
        data = prefix + data
        prefix = ''
        return data
      }
      return {
        next: () => {
          if (at < start) return restart()
          if (at === replayUntil) {
            replayUntil = null
            return { _tag: 'Live' }
          }
          const entry = entries[find(at)]
          if (!entry) return null
          if (entry.event._tag === 'Output') return { _tag: 'Output', data: output() }
          at = entry.end
          return entry.event
        },
        unread: () => end - at,
      }
    },
  }
}
