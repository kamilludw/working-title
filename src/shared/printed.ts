/** Colours and the like, titles and links, and one that is still being written. */
const CODES =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: that is what they are made of.
  /\x1b(?:\[[0-?]*[ -/]*(?:[@-~]|$)|\][^\x07\x1b\n]*(?:\x07|\x1b\\|$)|[ -/][0-~]|[0-Z\\^-~]|$)/g

/** What a command printed, as a terminal would leave it: without codes, and with the last state of a line that it wrote anew. */
export const printed = (text: string) => {
  const plain = text.replace(CODES, '')
  if (!plain.includes('\r')) return plain
  const lastState = (line: string) => line.split('\r').findLast((state) => state.trim() !== '') ?? ''
  return plain
    .split('\n')
    .map((line) => (line.includes('\r') ? lastState(line) : line))
    .join('\n')
}

/** Enough for any line that a person would read, of output that can be megabytes. */
const END = 8_192
/** The newest line that says something: with a letter or digit. Empty without one. */
export const newestLine = (text: string) =>
  printed(text.slice(-END))
    .split('\n')
    .findLast((line) => /[\p{L}\p{N}]/u.test(line))
    ?.trim() ?? ''
