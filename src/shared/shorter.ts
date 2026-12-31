import { fenceIn, isEndOf } from './fences.ts'

type Kind = 'fixed' | 'frame' | 'heading' | 'sentence' | 'bullet' | 'numbered' | 'row' | 'quote'
/** A part of a Markdown text that stays or goes as a whole. */
interface Piece {
  readonly kind: Kind
  readonly text: string
  /** What stands before it when it is the first of its block, and what comes after it. */
  readonly lead: string
  readonly gap: string
  /** The sentences of a paragraph have the same one. */
  readonly block: number
  /** Those that it makes no sense without: the bullets that it is in, the head of its table. */
  readonly needs: ReadonlyArray<number>
  /** Of a heading. */
  readonly level: number
  /** In a block of Markdown, which is for somebody else: nothing there says that something is missing. */
  readonly fence: number | null
}

const HEADING = /^ {0,3}(#{1,6})(?:\s|$)/
const UNDERLINE = /^ {0,3}(=+|-+)\s*$/
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}\s*$/
const BULLET = /^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+)\S/
const QUOTE = /^ {0,3}>/
const HTML = /^ {0,3}<[a-z!?/]/i
const DEFINITION = /^ {0,3}\[[^\]]+\]:/
const FORMULA = /^\s*(?:\$\$|\\\[)/
const TABLE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/
const isBlank = (line: string) => line.trim() === ''
const indentOf = (line: string) => (/^[ \t]*/.exec(line)?.[0] ?? '').replaceAll('\t', '    ').length

/** Code, links and what is bold or in quotation marks, in which no sentence ends. */
const WHOLE =
  /(`+)(?!`)[\s\S]*?[^`]\1(?!`)|\\\(.*?\\\)|!?\[[^\]\n]*\]\([^)\n]*\)|https?:\/\/[^\s)>]*[^\s)>.,;:!?]|\*\*[^\n]+?\*\*|__[^\n]+?__|(?<![\w*])\*[^\s*][^*\n]*\*|“[^”\n]*”|"[^"\n]*"|\([^()\n]*\)/g
const CODE = /(`+)(?!`)[\s\S]*?[^`]\1(?!`)|https?:\/\/\S+/g
/** The same length, with nothing in it that ends a sentence but at its own end. */
const masked = (text: string) =>
  text
    .replace(WHOLE, (found) => {
      const end = /^[*_]/.test(found) ? (/([.!?])[*_]+$/.exec(found)?.[1] ?? 'x') : 'x'
      // A capital, or no sentence would end before it.
      return `X${'x'.repeat(found.length - 2)}${end}`
    })
    // Another line can be the same sentence.
    .replace(/[\r\n]/g, ' ')
const SHORT = /(?:^|[\s(])(?:e\.g|i\.e|etc|vs|cf|approx|incl|no|dr|mrs?|ms|st|z\.B|bzw)\.\s*$/i
const segmenter = new Intl.Segmenter(undefined, { granularity: 'sentence' })
/** Where the sentences of a paragraph begin and end. */
const sentencesOf = (text: string) => {
  const found: Array<{ readonly start: number; readonly end: number }> = []
  let start = 0
  for (const { index, segment } of segmenter.segment(masked(text))) {
    const end = index + segment.length
    if (SHORT.test(segment) && end < text.length) continue
    found.push({ start, end: start + text.slice(start, end).trimEnd().length })
    start = end
  }
  return found.filter(({ end, start }) => end > start)
}

const isAsked = (text: string) => /\?(?=[\s"'”’)*_|]|$)/.test(text.replace(CODE, ''))

type Open = Omit<Piece, 'gap' | 'text'> & { readonly start: number; readonly end: number }

/** All of a text in pieces, first to last. */
export const piecesOf = (text: string): ReadonlyArray<Piece> => {
  const lines = text.split('\n')
  const starts = [0]
  for (const line of lines) starts.push((starts.at(-1) ?? 0) + line.length + 1)
  const pieces: Array<Open> = []
  let block = 0
  /** The bullets that the line is in, and how far in their words begin. */
  let within: Array<{ readonly at: number; readonly indent: number }> = []

  const read = (from: number, to: number, fence: number | null) => {
    const lineAt = (at: number) => (at < to ? (lines[at] ?? '') : '')
    const isTable = (at: number) =>
      lineAt(at).includes('|') && lineAt(at + 1).includes('-') && TABLE.test(lineAt(at + 1))
    const add = (kind: Kind, first: number, last: number, more: Partial<Open> = {}) => {
      const lead = /^\s*/.exec(lineAt(first))?.[0] ?? ''
      const start = (starts[first] ?? 0) + lead.length
      const end = (starts[last] ?? 0) + lineAt(last).trimEnd().length
      const needs = within.map(({ at }) => at)
      return pieces.push({ kind, lead, start, end, block: block++, needs, level: 0, fence, ...more }) - 1
    }
    /** The last line before one that is blank or begins something else. */
    const endOf = (first: number, isList: boolean) => {
      let at = first + 1
      while (at < to) {
        const line = lineAt(at)
        const [, , mark = ''] = BULLET.exec(line) ?? []
        const isNext = mark !== '' && (isList || !/^\d/.test(mark) || /^1[.)]/.test(mark))
        if (isBlank(line) || isNext || fenceIn(line) || isTable(at)) break
        if ([HEADING, RULE, QUOTE, FORMULA].some((start) => start.test(line))) break
        at++
      }
      return at - 1
    }
    const lastWhile = (first: number, isIn: (line: string) => boolean) => {
      let at = first
      while (at + 1 < to && isIn(lineAt(at + 1))) at++
      return at
    }

    let at = from
    while (at < to) {
      const line = lineAt(at)
      if (isBlank(line)) {
        at++
        continue
      }
      const indent = indentOf(line)
      within = within.filter((bullet) => bullet.indent <= indent)
      const opening = fenceIn(line)
      const bullet = RULE.test(line) ? null : BULLET.exec(line)
      let last = at
      if (opening) {
        const end = lines.findIndex((line, other) => other > at && other < to && isEndOf(line, opening))
        last = end < 0 ? to - 1 : end
        if (/^(?:md|markdown)$/i.test(opening.language) && fence === null && within.length === 0) {
          const opened = add('frame', at, at, { fence: at })
          read(at + 1, end < 0 ? to : end, at)
          within = []
          if (end >= 0) add('frame', end, end, { fence: at, needs: [opened] })
        } else add('fixed', at, last)
      } else if (HEADING.test(line)) add('heading', at, at, { level: HEADING.exec(line)?.[1]?.length ?? 1 })
      else if (RULE.test(line) || DEFINITION.test(line)) add('fixed', at, at)
      else if (HTML.test(line) || (indent >= 4 && within.length === 0 && !bullet)) {
        last = lastWhile(at, (line) => !isBlank(line))
        add('fixed', at, last)
      } else if (FORMULA.test(line)) {
        const isClosed = /(?:\$\$|\\\])\s*$/.test(line.replace(FORMULA, ''))
        const end = lines.findIndex((line, other) => other > at && other < to && /(?:\$\$|\\\])\s*$/.test(line))
        last = isClosed || end < 0 ? at : end
        add('fixed', at, last)
      } else if (QUOTE.test(line)) {
        last = lastWhile(at, (line) => QUOTE.test(line))
        const isCode = lines.slice(at, last + 1).some((line) => fenceIn(line.replace(/^[\s>]+/, '')))
        add(isCode ? 'fixed' : 'quote', at, last)
      } else if (isTable(at)) {
        last = lastWhile(at + 1, (line) => !isBlank(line) && line.includes('|'))
        const head = add(last === at + 1 ? 'fixed' : 'heading', at, at + 1, { level: 7 })
        for (let row = at + 2; row <= last; row++)
          add('row', row, row, { needs: [...within.map(({ at }) => at), head] })
      } else if (bullet) {
        last = endOf(at, true)
        const [, before = '', mark = '', gap = ''] = bullet
        const added = add(/^\d/.test(mark) ? 'numbered' : 'bullet', at, last)
        // Blanks beyond the fourth are code in the bullet.
        within.push({ at: added, indent: indentOf(before) + mark.length + (gap.length > 4 ? 1 : gap.length) })
      } else {
        last = endOf(at, false)
        const under = lines.slice(at + 1, last + 1).findIndex((line) => UNDERLINE.test(line))
        if (under >= 0) {
          last = at + 1 + under
          add('heading', at, last, { level: lineAt(last).includes('=') ? 1 : 2 })
        } else if (UNDERLINE.test(lineAt(last + 1)) && last + 1 < to) {
          // As `---` below a text makes that a heading.
          last++
          add('heading', at, last, { level: 2 })
        } else {
          const lead = /^\s*/.exec(line)?.[0] ?? ''
          const start = (starts[at] ?? 0) + lead.length
          const words = text.slice(start, (starts[last] ?? 0) + lineAt(last).length)
          const needs = within.map(({ at }) => at)
          for (const it of sentencesOf(words))
            pieces.push({
              ...{ kind: 'sentence', lead, start: start + it.start, end: start + it.end },
              ...{ block, needs, level: 0, fence },
            })
          block++
        }
      }
      at = last + 1
    }
  }
  read(0, lines.length, null)
  return pieces.map(({ end, start, ...piece }, at) => {
    const next = pieces[at + 1]
    const isNew = next?.block !== piece.block
    return {
      ...piece,
      lead: at === 0 ? text.slice(0, start) : piece.lead,
      text: text.slice(start, end),
      gap: text.slice(end, next && (isNew ? next.start - next.lead.length : next.start)),
    }
  })
}

const canGo = ({ kind, text }: Piece) => !['fixed', 'frame', 'heading'].includes(kind) && !isAsked(text)

const isInList = ({ kind, level }: Piece) => ['bullet', 'numbered', 'row'].includes(kind) || level === 7
/** The last of what belongs to a question: what is in its bullet, or a list or table right below its paragraph. */
const endOfAsked = (pieces: ReadonlyArray<Piece>, at: number) => {
  const { block, fence, kind, needs } = pieces[at] ?? { block: -1, fence: null, kind: 'fixed', needs: [] }
  const isBelow = (it: Piece | undefined) =>
    it !== undefined &&
    it.fence === fence &&
    (it.needs.length > needs.length || (kind === 'sentence' && it.needs.length === needs.length && isInList(it)))
  let next = at + 1
  while (pieces[next]?.block === block) next++
  if (!isBelow(pieces[next])) return at
  while (isBelow(pieces[next])) next++
  return next - 1
}

/** Those that are left when only the `wanted` ones are to stay: with what they need, code, and questions to the user. */
const leftOf = (pieces: ReadonlyArray<Piece>, wanted: ReadonlyArray<number>) => {
  const left = new Set(wanted.filter((at) => pieces[at]))
  for (const [at, piece] of pieces.entries())
    if (!canGo(piece) && piece.kind !== 'frame' && piece.kind !== 'heading')
      for (let to = piece.kind === 'fixed' ? at : endOfAsked(pieces, at); to >= at; to--) left.add(to)
  // A text for somebody else can get shorter, but not go.
  for (const fence of new Set(pieces.map(({ fence }) => fence)))
    if (fence !== null) {
      const inside = [...pieces.entries()].filter(([, piece]) => piece.fence === fence)
      const isEmpty = !inside.some(([at]) => left.has(at))
      for (const [at, piece] of inside) if (isEmpty || piece.kind === 'frame') left.add(at)
    }
  for (const at of [...left]) for (const need of pieces[at]?.needs ?? []) left.add(need)
  // From the last on, as one can be there only for a smaller one below it.
  for (let at = pieces.length - 1; at >= 0; at--) {
    const heading = pieces[at]
    if (heading?.kind !== 'heading' || heading.level > 6) continue
    const end = pieces.findIndex(
      (it, other) => other > at && (it.fence !== heading.fence || (it.kind === 'heading' && it.level <= heading.level)),
    )
    const below = pieces.slice(at + 1, end < 0 ? undefined : end)
    if (below.length === 0 || below.some((_, other) => left.has(at + 1 + other))) left.add(at)
  }
  return left
}

const breaksIn = (gap: string) => gap.split('\n').length
const wider = (one: string, other: string) => (breaksIn(other) > breaksIn(one) ? other : one)
const MARK = '…'
const markFor = ({ kind, lead, text }: Piece) => {
  if (kind === 'row') return `${lead}| ${MARK} |`
  if (kind === 'quote') return `${lead}> ${MARK}`
  const [mark = ''] = kind === 'bullet' || kind === 'numbered' ? (/^\S+/.exec(text) ?? []) : []
  return `${lead}${mark && `${mark} `}${MARK}`
}

/** What is left of a text, word for word, with `…` where something is missing. */
export const cutTo = (text: string, wanted: ReadonlyArray<number>) => {
  const pieces = piecesOf(text)
  const left = leftOf(pieces, wanted)
  let shorter = ''
  let gap = ''
  /** The block that the last thing written was in, and whether that was the mark. */
  let block = -1
  let isMarked = false
  for (const [at, piece] of pieces.entries()) {
    if (left.has(at)) {
      shorter += `${gap}${piece.block === block ? '' : piece.lead}${piece.text}`
      gap = piece.gap
      isMarked = false
    } else {
      const goesOn = piece.block === block
      // The others would get another number.
      const isNumber = piece.kind === 'numbered' && piece.needs.every((need) => left.has(need))
      const isShown = piece.fence === null && (!isMarked || isNumber)
      if (isShown) shorter += goesOn ? ` ${MARK}` : `${gap}${markFor(piece)}`
      gap = isShown || shorter === '' ? piece.gap : wider(gap, piece.gap)
      if (!isShown) continue
      isMarked = true
    }
    block = piece.block
  }
  return shorter + (left.has(pieces.length - 1) ? gap : '')
}

export const wordsIn = (text: string) => text.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length

/** Which pieces of what is left could still go. */
const looseIn = (pieces: ReadonlyArray<Piece>, kept: ReadonlyArray<number> | null) => {
  const left = leftOf(pieces, kept ?? pieces.map((_, at) => at))
  const least = leftOf(pieces, [])
  return pieces.flatMap((piece, at) => (canGo(piece) && left.has(at) && !least.has(at) ? [at] : []))
}

const LEAST_WORDS = 60
/** Whether there is enough in it that could go. */
export const canShorten = (text: string, kept: ReadonlyArray<number> | null = null) =>
  wordsIn(text) >= LEAST_WORDS && looseIn(piecesOf(text), kept).length > 1

/** What is left of it, with a number before each piece that could go. */
export const numberedText = (text: string, kept: ReadonlyArray<number> | null) => {
  const pieces = piecesOf(text)
  const loose = new Set(looseIn(pieces, kept))
  const left = leftOf(pieces, kept ?? pieces.map((_, at) => at))
  return pieces
    .map((piece, at) => (left.has(at) ? `${loose.has(at) ? `[${at}] ` : ''}${piece.text}${piece.gap || '\n'}` : ''))
    .join('')
}

/** The pieces to keep, as an agent named them by their numbers. Null when it said something else, or nothing would go. */
export const chosenIn = (answer: string, text: string, kept: ReadonlyArray<number> | null) => {
  if (!/^[\d\s,;.[\]–-]+$/.test(answer)) return null
  const loose = looseIn(piecesOf(text), kept)
  const named = [...answer.matchAll(/(\d+)\]?(?:\s*[-–]\s*\[?(\d+))?/g)].map(([, from, to = from]) => [
    Number(from),
    Number(to),
  ])
  const chosen = loose.filter((at) => named.some(([from = 0, to = 0]) => from <= at && at <= to))
  const left = leftOf(piecesOf(text), chosen)
  return chosen.length === 0 || loose.every((at) => left.has(at)) ? null : chosen
}
