const LINES = 100
const LINE = 400

/**
 * The lines before the last error in a log of GitHub Actions. After it come the steps that clean up, and gh can't always
 * tell which step a line is from.
 */
export const endOfFailure = (log: string) => {
  const lines = log
    .trimEnd()
    .split('\n')
    .map((line) =>
      line
        // Job, step and time.
        .replace(/^(?:[^\t]*\t[^\t]*\t)?\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z ?/, '')
        // biome-ignore lint/suspicious/noControlCharactersInRegex: that is what colours are made of.
        .replace(/\u001B\[[\d;?]*[A-Za-z]|\r/g, ''),
    )
  const error = lines.findLastIndex((line) => line.startsWith('##[error]'))
  return lines
    .slice(0, error === -1 ? lines.length : error + 1)
    .slice(-LINES)
    .map((line) => (line.length > LINE ? `${line.slice(0, LINE)}…` : line))
    .join('\n')
}
