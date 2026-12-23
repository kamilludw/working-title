import { LanguageDescription } from '@codemirror/language'
import { languages } from '@codemirror/language-data'
import { classHighlighter, highlightCode } from '@lezer/highlight'

export interface Token {
  readonly text: string
  /** Empty for plain text. */
  readonly classes: string
}
export type Highlighter = (code: string) => ReadonlyArray<Token>

/** For the name after the fence, which may be a language or a file extension. Null when there is none. */
export const highlighterFor = async (name: string): Promise<Highlighter | null> => {
  const language =
    LanguageDescription.matchLanguageName(languages, name, false) ??
    LanguageDescription.matchFilename(languages, `file.${name}`)
  if (!language) return null
  const { parser } = (await language.load()).language
  return (code) => {
    const tokens: Array<Token> = []
    highlightCode(
      code,
      parser.parse(code),
      classHighlighter,
      (text, classes) => tokens.push({ text, classes }),
      () => tokens.push({ text: '\n', classes: '' }),
    )
    return tokens
  }
}
