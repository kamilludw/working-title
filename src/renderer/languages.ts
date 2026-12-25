import { LanguageDescription, LanguageSupport, StreamLanguage } from '@codemirror/language'
import { languages as known } from '@codemirror/language-data'

/** What goes on over lines, until `end`. */
interface Inside {
  readonly style: 'comment' | 'string'
  readonly end: RegExp
}

const terraform = StreamLanguage.define<{ inside: Inside | null }>({
  name: 'terraform',
  startState: () => ({ inside: null }),
  token: (stream, state) => {
    if (!state.inside && stream.match('/*')) state.inside = { style: 'comment', end: /^.*?\*\// }
    if (state.inside) {
      const { end, style } = state.inside
      if (stream.match(end)) state.inside = null
      else stream.skipToEnd()
      return style
    }
    const heredoc = stream.match(/^<<-?([\w-]+)/)
    if (heredoc) {
      state.inside = { style: 'string', end: new RegExp(`^\\s*${(heredoc as RegExpMatchArray)[1]}\\s*$`) }
      return 'string'
    }
    if (stream.match(/^(?:#|\/\/).*/)) return 'comment'
    if (stream.match(/^"(?:[^"\\]|\\.)*"?/)) return 'string'
    if (stream.match(/^\d+(?:\.\d+)?/)) return 'number'
    if (stream.match(/^(?:true|false|null)\b/)) return 'atom'
    // A block has a name, labels and a brace. What is before `=` is an argument.
    if (stream.match(/^[\w-]+(?=(?:\s+(?:"[^"]*"|[\w-]+))*\s*\{)/)) return 'keyword'
    if (stream.match(/^[\w-]+(?=\s*=(?!=))/)) return 'propertyName'
    if (!stream.match(/^[\w.-]+/)) stream.next()
    return null
  },
  languageData: { commentTokens: { line: '#', block: { open: '/*', close: '*/' } } },
})

const own = [
  LanguageDescription.of({
    name: 'SQL',
    extensions: ['sql'],
    load: async () => {
      const [{ jinja }, { sql }] = await Promise.all([import('@codemirror/lang-jinja'), import('@codemirror/lang-sql')])
      const base = sql()
      const { language } = jinja({ base })
      // Only its colours: with the rest of it, `(` and quotes would no longer close by themselves.
      return new LanguageSupport(language, [base.support, language.data.of({ commentTokens: { line: '--' } })])
    },
  }),
  LanguageDescription.of({
    name: 'Shell',
    extensions: ['zsh'],
    filename: /^\.(?:env(?:rc|\..+)?|zshrc|zshenv|zprofile|bashrc|bash_profile|profile)$/,
    load: () => (known.find(({ name }) => name === 'Shell') as LanguageDescription).load(),
  }),
  LanguageDescription.of({
    name: 'Terraform',
    alias: ['hcl'],
    extensions: ['tf', 'tfvars', 'hcl'],
    load: async () => new LanguageSupport(terraform),
  }),
]

/** Every language with colours here. What comes first wins. */
export const languages: ReadonlyArray<LanguageDescription> = [...own, ...known]
