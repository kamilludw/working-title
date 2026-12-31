/** What the app was built from, set by the build. `folder` is the repo itself, also when that was in a worktree. */
declare const __SOURCE__: { readonly commit: string; readonly folder: string }
export const SOURCE = __SOURCE__

const FROM = '[data-from]'
const fromOf = (part: Element) => part.getAttribute('data-from') ?? ''
const fileOf = (part: Element) => fromOf(part).replace(/:\d+$/, '')

/** The part at a place of the window, and all around it, from the inside out. */
export const partsAt = (x: number, y: number): ReadonlyArray<Element> => {
  const parts: Array<Element> = []
  let part = document.elementFromPoint(x, y)?.closest(FROM)
  while (part) {
    parts.push(part)
    part = part.parentElement?.closest(FROM)
  }
  return parts
}

const MOST = 40
const nameOf = (part: Element) => {
  const labels = part instanceof HTMLInputElement || part instanceof HTMLTextAreaElement ? part.labels : null
  const label = part.getAttribute('aria-label') ?? labels?.[0]?.textContent ?? part.textContent
  const text = label.replace(/\s+/g, ' ').trim()
  return text.length > MOST ? `${text.slice(0, MOST).trimEnd()}…` : text
}

/** What the message box gets. Every icon button is in one file, so it also has the nearest part of another one. */
export const placeOfPart = (part: Element) => {
  let around = part.parentElement?.closest(FROM)
  while (around && fileOf(around) === fileOf(part)) around = around.parentElement?.closest(FROM)
  const name = nameOf(part)
  return [
    `${name === '' ? '' : `“${name}”, `}${fromOf(part)}`,
    `${around ? `in ${fromOf(around)}, ` : ''}built from ${SOURCE.commit}`,
  ].join('\n')
}
