const FEWEST = 3
const isBlank = (line: string) => line.trim() === ''

/** A text without its long gaps, which would push the rest out of sight: how many blank lines there are instead. */
export const withoutGaps = (text: string): ReadonlyArray<string | number> => {
  const lines = text.split('\n')
  const parts: Array<string | number> = []
  let kept: Array<string> = []
  const keep = () => {
    if (kept.length > 0) parts.push(kept.join('\n'))
    kept = []
  }
  for (let at = 0; at < lines.length; ) {
    const next = lines.findIndex((line, index) => index >= at && !isBlank(line))
    const end = next === -1 ? lines.length : next
    if (end - at < FEWEST) kept.push(...lines.slice(at, end + 1))
    else {
      keep()
      parts.push(end - at)
      kept.push(...lines.slice(end, end + 1))
    }
    at = end + 1
  }
  keep()
  return parts
}
