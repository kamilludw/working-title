/** A number as it is compared: `1,873.50ms` is 1873.5 in ms. Without a unit where it has none, or none that is known. */
export interface Figure {
  readonly value: string
  readonly unit: string
}
export interface Place {
  readonly start: number
  readonly end: number
}

const RUN = /\d(?:[\d,.]*\d)?/g
const PLAIN = /^\d+(?:\.\d+)?$/
const GROUPED = /^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/
/** Part of a name, a path, a ticket's key, a time, a date, a decimal, a pull request, or a place in a file or a list. */
const NOT_AFTER =
  /[\p{L}\p{N}_#/\\.@]$|[\p{L}\p{N}-]-$|\d:$|\.\w+:$|\b(?:[pm]rs?|(?:pull|merge) requests?|issues?|tickets?|lines?)\s+$/iu
const NOT_BEFORE =
  /^(?:[_/\\][\p{L}\p{N}]|_|-[\p{L}\p{N}]|\.[\p{L}_]|:\S|(?:st|nd|rd|th)\b|[\p{L}µ°]+[\p{N}_]|[\p{L}µ°]{6})/iu
const UNIT = /^(?:(%|[\p{L}µ°]+)|[ \u00a0\u202f](%|[mµun]?s|min|h|[kmgt]?i?b)(?![\p{L}\p{N}_]))/iu
/** More than either of those looks at. */
const NEAR = 20

const normal = (written: string) => {
  const value = written.replaceAll(',', '')
  return value.includes('.') ? value.replace(/\.?0+$/, '') : value
}

/** The numbers in a text, but for those that only name something, such as a date, a version or a ticket. */
export const figuresIn = (text: string): ReadonlyArray<Figure & Place & { readonly written: string }> =>
  [...text.matchAll(RUN)].flatMap(({ 0: run, index }) => {
    // What isn't one number with its thousands is several, as in a file of values.
    const parts = PLAIN.test(run) || GROUPED.test(run) ? [run] : run.split(',')
    let at = index
    return parts.flatMap((written, nth) => {
      const [start, end] = [at, at + written.length]
      at = end + 1
      if (!(PLAIN.test(written) || GROUPED.test(written)) || /^0\d/.test(written)) return []
      if (nth === 0 && NOT_AFTER.test(text.slice(Math.max(0, start - NEAR), start))) return []
      const after = nth === parts.length - 1 ? text.slice(end, end + NEAR) : ''
      if (NOT_BEFORE.test(after)) return []
      const [, glued, apart] = UNIT.exec(after) ?? []
      return { value: normal(written), unit: (glued ?? apart ?? '').toLowerCase(), start, end, written }
    })
  })

/** Where only one of them says what it counts, nothing speaks against it. */
export const isSame = (one: Figure, other: Figure) =>
  one.value === other.value && (one.unit === '' || other.unit === '' || one.unit === other.unit)

/** A bare 7 or 12 is everywhere. */
export const counts = ({ unit, value }: Figure) => unit !== '' || !/^\d{1,2}$/.test(value)
/** Whether it is hardly there by chance: with four digits, not counting the zeros at either end. */
export const isRare = ({ value }: Figure) => value.replace('.', '').replace(/^0+|0+$/g, '').length >= 4
/** How many others of its line the output has to have beside one that isn't. */
export const COMPANY = 2

export const encode = ({ unit, value }: Figure) => `${value}${unit}`
export const decode = (text: string): Figure => {
  const [, value = '', unit = ''] = /^([\d.]*)(.*)$/s.exec(text) ?? []
  return { value, unit }
}
