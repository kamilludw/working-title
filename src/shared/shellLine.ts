/** What a shell takes as text: the lines of a heredoc, what is quoted, a comment, and where output goes. */
const HEREDOC = /(?<!<)<<-?[ \t]*(['"]?)(\w+)\1(?!<)([^\n]*)\n(?:[^\n]*\n)*?[ \t]*\2(?=\n|$)/g
const TEXT = /\\[\s\S]|'[^']*'|"(?:\\[\s\S]|[^"\\])*"|(?<![^\s;|&()])#[^\n]*/g
const TARGET = /&>>?|\d*>&\d|\d*>[>|]?/g
/** `[[ … ]]` and `$(( … ))`: what is in them looks like commands. */
const EXPRESSION = /(?<!\S)\[\[\s[^\n]*?\s\]\]|\$\(\([^\n]*?\)\)/g
/** What stands before a command without being one. */
const BEFORE =
  /^(?:(?:do|then|else|if|elif|while|until|time|timeout(?:\s+(?:-\S+|\d\S*))+|command|env|!|\{|\w+=\S*)(?:\s+|$)|(?:\/usr)?\/bin\/)+/

/**
 * The commands in a line, for a look at what each is: quoted text is only `_`. Unlike the project's rules, which must be
 * sure, this makes something of every line.
 */
export const commandsIn = (line: string): ReadonlyArray<string> =>
  line
    .replace(HEREDOC, '$3')
    .replace(TEXT, (text) => (text.startsWith('#') ? '' : text === '\\\n' ? ' ' : '_'))
    .replace(EXPRESSION, '_')
    .replace(TARGET, ' > ')
    .split(/[;|&\n()`]+/)
    .map((command) => command.trim().replace(BEFORE, '').replace(/^\$$/, ''))
    .filter((command) => command !== '')

/** What a command has git do, such as `commit`. */
export const gitIn = (command: string) => /^git\s+(?:-[Cc]\s+\S+\s+|-\S+\s+)*([\w-]+)/.exec(command)?.[1]
