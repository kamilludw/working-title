/** Part of a text, from its first character to after its last. */
export interface Range {
  readonly from: number
  readonly to: number
}
/** What two sides disagree about, as git marks it in a file. */
export interface MarkedConflict extends Range {
  /** Both with their line breaks, without the marks. */
  readonly current: Range
  readonly incoming: Range
  /** The lines of the marks, without their line breaks. `base` is before what both had, which git can be set to show. */
  readonly marks: {
    readonly current: Range
    readonly base: Range | null
    readonly incoming: Range
    readonly end: Range
  }
}

const MARK = /^(?:<{7}|\|{7}|>{7})(?: .*)?\r?$|^={7}\r?$/gm

/** The conflicts in a text that have all their marks, and how many marks are left over: the user edits them freely. */
export const findConflicts = (text: string) => {
  const conflicts: Array<MarkedConflict> = []
  let loose = 0
  let open: { current?: Range; base?: Range; incoming?: Range } = {}
  const drop = () => {
    loose += Object.keys(open).length
    open = {}
  }
  const after = ({ to }: Range) => Math.min(to + 1, text.length)
  for (const { 0: line, index: from } of text.matchAll(MARK)) {
    const mark = { from, to: from + line.length }
    const { base, current, incoming } = open
    if (line.startsWith('<')) {
      drop()
      open.current = mark
    } else if (line.startsWith('|') && current && !base && !incoming) open.base = mark
    else if (line.startsWith('=')) {
      // By itself this underlines a heading.
      if (current && !incoming) open.incoming = mark
    } else if (line.startsWith('>') && current && incoming) {
      conflicts.push({
        from: current.from,
        to: after(mark),
        current: { from: after(current), to: (base ?? incoming).from },
        incoming: { from: after(incoming), to: from },
        marks: { current, base: base ?? null, incoming, end: mark },
      })
      open = {}
    } else loose++
  }
  drop()
  return { conflicts, loose }
}

export type Taken = 'current' | 'incoming' | 'both'
/** What replaces a conflict. */
export const taking = (text: string, { current, incoming }: MarkedConflict, taken: Taken) => {
  const [one, other] = [current, incoming].map(({ from, to }) => text.slice(from, to))
  return taken === 'both' ? `${one}${other}` : `${taken === 'current' ? one : other}`
}
