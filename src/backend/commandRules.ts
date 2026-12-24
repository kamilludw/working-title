import { basename, isAbsolute, relative, resolve } from 'node:path'

/** Tools whose first argument says what they do. */
const TWO_WORDS = new Set(
  'npm pnpm yarn bun npx bunx pnpx uvx git gh cargo go just make docker uv poetry dotnet mvn gradle swift bundle rake composer deno turbo nx rails mix'.split(
    ' ',
  ),
)
/** Arguments of those that only say that something else follows. */
const WRAPPERS = new Set(['run', 'exec', 'x', 'dlx', 'tool', 'compose', 'workspace', 'pr', 'issue', 'release', 'repo'])
/** Tools that do one thing. */
const ONE_WORD = new Set(
  'pytest vitest jest tsc eslint biome prettier ruff mypy pyright rspec rubocop phpunit xcodebuild swiftlint golangci-lint shellcheck gofmt rustfmt playwright'.split(
    ' ',
  ),
)
/** They run whatever they are given. */
const INTERPRETERS = new Set('node python python3 ruby perl php sh bash zsh fish tsx ts-node bun deno'.split(' '))
const RUNS_ANYTHING = new Set([...INTERPRETERS, 'env', 'sudo', 'xargs', 'eval', 'command', 'time', 'nohup', 'ssh'])
/** What can't be taken back, reaches others or brings in code of others: those are asked each time. */
const GRAVE =
  /^(publish|push|reset|clean|config|merge|delete|remove|rm|api|auth|login|logout|secret|deploy|upload|destroy|prune|checkout|restore|rebase|stash|create|comment|edit|review|close|reopen|install|i|ci|update|upgrade)$/

/** Nothing in it means anything to a shell, a pattern or a path outside. */
const isPlain = (word: string) =>
  /^[\w@./:+=-]+$/.test(word) && !word.startsWith('-') && !word.split('/').includes('..')
const isScript = (word: string) => word.includes('/') && !isAbsolute(word)

interface Part {
  readonly words: ReadonlyArray<string>
  /** Whether it reads what the part before it prints. */
  readonly piped: boolean
}

/** The commands in a line, or null when it has anything that isn't plain: then nobody can tell what it does. */
export const partsOf = (line: string): ReadonlyArray<Part> | null => {
  const parts: Array<{ words: Array<string>; piped: boolean }> = [{ words: [], piped: false }]
  const token =
    /\s*(?:(2>&1|2>\/dev\/null)(?=[\s|;]|$)|(&&|\|\||[|;])|((?:'[^']*'|"[^"$`\\!]*"|[^\s'"$`\\!(){}<>#~;&|])+))[ \t]*/y
  const text = line.trim()
  if (text.includes('\n')) return null
  while (token.lastIndex < text.length) {
    const [found, silenced, separator, word] = token.exec(text) ?? []
    if (found === undefined) return null
    if (separator !== undefined) parts.push({ words: [], piped: separator === '|' })
    else if (silenced === undefined && word !== undefined)
      parts.at(-1)?.words.push(word.replace(/'([^']*)'|"([^"]*)"/g, (_, single, double) => single ?? double))
  }
  return parts.every(({ words }) => words.length > 0) ? parts : null
}

const isInside = (folder: string, path: string) => {
  const route = relative(folder, path)
  return route !== '..' && !route.startsWith('../') && !isAbsolute(route)
}
/** Changes nothing and shows nothing from outside the folder. */
const isHarmless = ({ piped, words }: Part, folder: string) => {
  const [tool = '', ...args] = words
  if (tool === 'cd') {
    const [to = '', ...more] = args
    return to !== '' && !to.startsWith('-') && more.length === 0 && isInside(folder, resolve(folder, to))
  }
  if (tool === 'echo' || tool === 'true' || tool === 'pwd') return true
  return piped && /^(head|tail|grep|wc|cat)$/.test(tool) && !args.some((arg) => /\/|\.\./.test(arg))
}

/** The first words of a command that say what it does, or null when saying yes to those would say yes to anything. */
const ruleOf = ([tool = '', second = '', third = '']: ReadonlyArray<string>) => {
  const rule = (...words: ReadonlyArray<string>) =>
    words.every(isPlain) && !words.some((word) => GRAVE.test(word)) && (tool === 'git' || !words.includes('add'))
      ? words.join(' ')
      : null
  if (isScript(tool)) return RUNS_ANYTHING.has(basename(tool)) ? null : rule(tool)
  if (WRAPPERS.has(second) && TWO_WORDS.has(tool))
    return third === '' || RUNS_ANYTHING.has(basename(third)) ? null : rule(tool, second, third)
  if (INTERPRETERS.has(tool) && isScript(second)) return rule(tool, second)
  if (TWO_WORDS.has(tool)) return second === '' || RUNS_ANYTHING.has(basename(second)) ? null : rule(tool, second)
  return ONE_WORD.has(tool) ? rule(tool) : null
}

const covers = (rule: string, words: ReadonlyArray<string>) =>
  rule.split(' ').every((word, index) => words[index] === word)

/**
 * What the user would have to always allow in a project for this command to run without asking: nothing when `allowed`
 * covers it already, and null when there is no such rule. `at` is where it runs, `folder` what it has to stay in.
 */
export const missingRules = (
  line: string,
  allowed: ReadonlyArray<string>,
  folder: string,
  at = folder,
): ReadonlyArray<string> | null => {
  const parts = partsOf(line)
  if (parts === null || !isInside(folder, at)) return null
  // In another folder the same path is another script.
  const moves =
    at !== folder || parts.some(({ words: [tool, to = ''] }) => tool === 'cd' && resolve(folder, to) !== folder)
  if (
    moves &&
    parts.some(({ words: [tool = '', second = ''] }) => isScript(tool) || (INTERPRETERS.has(tool) && isScript(second)))
  )
    return null
  const open = parts.filter((part) => !isHarmless(part, folder) && !allowed.some((rule) => covers(rule, part.words)))
  const rules = open.map(({ words }) => ruleOf(words))
  return rules.every((rule) => rule !== null) ? [...new Set(rules)] : null
}
