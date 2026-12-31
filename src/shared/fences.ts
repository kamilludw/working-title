interface Fence {
  readonly marks: string
  readonly language: string
}

/** The start of a block of code in Markdown, also one in a list. */
export const fenceIn = (line: string): Fence | null => {
  const [, marks, language = ''] =
    /^\s*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*(`{3,}(?!.*`)|~{3,})[ \t]*(\S*)/.exec(line) ?? []
  return marks === undefined ? null : { marks, language }
}
export const isEndOf = (line: string, { marks }: Fence) => {
  const end = line.trim()
  return end.startsWith(marks) && end === marks.charAt(0).repeat(end.length)
}
