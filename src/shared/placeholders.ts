/** `{{ticket}}`. Whatever has no value is a blank for the user to fill in, whatever it is called. */
const PLACEHOLDER = /\{\{\s*([^{}\s][^{}\n]{0,60}?)\s*\}\}/g

/** What the app itself can fill in. */
export const KNOWN = ['ticket', 'branch', 'selection', 'clipboard'] as const
export type Known = (typeof KNOWN)[number]

/** Puts the values in, all at once, so that a `{{…}}` in one of them stays as it is. Those that are null stay blank. */
export const fill = (text: string, values: Readonly<Record<string, string | null>>) =>
  text.replace(PLACEHOLDER, (blank, name: string) => (Object.hasOwn(values, name) ? (values[name] ?? blank) : blank))

/** The names in a text, each once. */
export const namesIn = (text: string) => [...new Set([...text.matchAll(PLACEHOLDER)].map(([, name = '']) => name))]

export interface Range {
  readonly from: number
  readonly to: number
}
/** The next blank after a selection, or the one before it, round the ends. Null when there is none. */
export const nextBlank = (text: string, { from, to }: Range, step: 1 | -1 = 1): Range | null => {
  const blanks = [...text.matchAll(PLACEHOLDER)].map(({ 0: all, index }) => ({ from: index, to: index + all.length }))
  const found = step === 1 ? blanks.find((it) => it.from >= to) : blanks.findLast((it) => it.to <= from)
  return found ?? blanks.at(step === 1 ? 0 : -1) ?? null
}
