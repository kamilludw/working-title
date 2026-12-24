import { LanguageDescription } from '@codemirror/language'
import { languages } from '@codemirror/language-data'

export interface Heading {
  /** From 1. */
  readonly level: number
  /** From 1. */
  readonly line: number
  /** As it is written, without the marks of the heading. */
  readonly text: string
}

export const isMarkdown = (path: string) => /\.(md|markdown)$/i.test(path)

/** The headings of a Markdown text, first to last. What is before the text, between `---`, has none. */
export const headingsIn = async (text: string): Promise<ReadonlyArray<Heading>> => {
  const support = await LanguageDescription.matchFilename(languages, 'a.md')?.load()
  if (!support) return []
  const start = /^---\n[\s\S]*?\n---(?:\n|$)/.exec(text)?.[0].length ?? 0
  const found: Array<Heading> = []
  let line = 1
  let at = 0
  support.language.parser.parse(text).iterate({
    enter: ({ from, name, to }) => {
      const level = Number(/^(?:ATX|Setext)Heading(\d)$/.exec(name)?.[1])
      if (!level || from < start) return
      for (; at < from; at++) if (text[at] === '\n') line++
      const [first = ''] = text.slice(from, to).split('\n')
      found.push({ level, line, text: first.replace(/^#+\s*|\s+#+\s*$/g, '') })
    },
  })
  return found
}
