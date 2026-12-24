const SHELL = /^(?:\/\S+\/)?(?:zsh|bash|sh) -l?c (?:'([^']*)'|"((?:[^"\\]|\\.)*)"|([^\s'"]+))$/s

/** What Codex runs, without the shell it runs it in: `cat a` for `/bin/zsh -lc 'cat a'`. */
export const bare = (command: string) => {
  const [, plain, escaped, word] = SHELL.exec(command) ?? []
  return plain ?? escaped?.replace(/\\([$`"\\!])/g, '$1') ?? word ?? command
}
