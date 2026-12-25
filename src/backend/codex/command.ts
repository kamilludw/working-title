/** Only where shells are installed: one with such a name anywhere else could be any program. */
const SHELL = /^(?:(?:\/usr(?:\/local)?|\/opt\/homebrew)?\/bin\/)?(?:zsh|bash|sh) -l?c (.+)$/s
/**
 * What means one text to a shell, with nothing for it to fill in. Codex puts several in a row, without a space. The
 * project's rules go by what is read here, so anything else is left as it is.
 */
const PIECE = /'([^']*)'|"((?:[^"\\$`]|\\[$`"\\])*)"|\\(')|([\w+\-./:@\]]+)/gy

/** What Codex runs, without the shell it runs it in: `cat a` for `/bin/zsh -lc 'cat a'`. */
export const bare = (command: string) => {
  const quoted = SHELL.exec(command)?.[1]
  if (quoted === undefined) return command
  // Sticky, so it ends at the first thing that is none.
  const pieces = [...quoted.matchAll(PIECE)]
  if (pieces.reduce((sum, [all]) => sum + all.length, 0) < quoted.length) return command
  return pieces
    .map(([, plain, escaped, quote, word]) => plain ?? escaped?.replace(/\\(.)/g, '$1') ?? quote ?? word)
    .join('')
}
