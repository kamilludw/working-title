import { basename, isAbsolute, relative, resolve } from 'node:path'

/** Tools whose first argument says what they do. */
const TWO_WORDS = new Set(
  'npm pnpm yarn bun npx bunx pnpx uvx git gh cargo go just make docker uv poetry dotnet mvn gradle swift bundle rake composer deno turbo nx rails mix'.split(
    ' ',
  ),
)
/** Arguments of those that only say that something else follows. */
const WRAPPERS = new Set(['run', 'exec', 'x', 'dlx', 'tool', 'compose', 'workspace', 'pip', 'nuget', 'cache'])
/** Tools that do one thing. */
const ONE_WORD = new Set(
  'pytest vitest jest tsc eslint biome prettier ruff mypy pyright rspec rubocop phpunit xcodebuild swiftlint golangci-lint shellcheck gofmt rustfmt playwright'.split(
    ' ',
  ),
)
/** They run whatever they are given. */
const INTERPRETERS = new Set('node python python3 ruby perl php sh bash zsh fish tsx ts-node bun deno'.split(' '))
const RUNS_ANYTHING = new Set([
  ...INTERPRETERS,
  ...'env sudo xargs eval command time nohup ssh npm npx pnpm pnpx yarn bunx uvx cross-env cross-env-shell dotenv dotenvx env-cmd concurrently nodemon'.split(
    ' ',
  ),
])
/** What git does that no argument turns into something else. Not `branch` or `tag`, say, which delete too. */
const GIT = new Set(
  'add blame cat-file cherry-pick commit describe diff fetch grep log ls-files ls-tree merge-base mv pull rev-list rev-parse revert shortlog show status'.split(
    ' ',
  ),
)
/** What only reads on GitHub, of a pull request, a run or anything else. */
const GH = new Set(['view', 'list', 'status', 'checks', 'diff', 'watch'])
/** Things of Docker's that the next word does something to. */
const DOCKER = new Set('builder buildx container context image manifest network plugin system volume'.split(' '))
/** Every argument of these can be one more thing to do. */
const TASKS = new Set('make just rake gradle gradlew mvn mvnw turbo nx'.split(' '))
const NODE = /^(-C|--(scr|pref|node-o|user|glob|dir|cwd))/
/** Options that run another program, write or work anywhere, or lose something. Many tools accept them shortened. */
const RISKY: ReadonlyMap<string, RegExp> = new Map([
  ['git', /^(-[a-zA-Z]*O|-f$|--(op|ou|upl|ex(?![acip])|forc))/],
  ['go', /^--?(exec|toolexec|vettool|overlay|modfile|o|C)(=|$)/],
  ['make', /^-[^-]*[fCIE]|^--(e|f|ma|di|inc)|=/],
  ['cargo', /^--(config|manifest-path)/],
  ['docker', /^(-v|-o|--volumes|--output)/],
  ['npm', NODE],
  ['pnpm', NODE],
  ['yarn', NODE],
  ['bun', NODE],
])
/** After `--` they have paths, or what goes to the script. */
const ENDS_OPTIONS = new Set(['git', 'npm', 'pnpm', 'yarn', 'bun'])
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

const runsAnything = (word: string) => RUNS_ANYTHING.has(basename(word).replace(/(?<=.)@.*/, ''))
const isRisky = (tool: string, args: ReadonlyArray<string>) => {
  const name = basename(tool)
  if (TASKS.has(name) && args.some((arg) => GRAVE.test(arg))) return true
  const end = ENDS_OPTIONS.has(name) ? args.indexOf('--') : -1
  const options = end === -1 ? args : args.slice(0, end)
  return options.some((arg) => RISKY.get(name)?.test(arg))
}

/** The first words of a command that say what it does, or null when saying yes to those would say yes to anything. */
const ruleOf = ([tool = '', ...args]: ReadonlyArray<string>): string | null => {
  const [second = '', third = '', ...more] = args
  const rule = (...words: ReadonlyArray<string>) =>
    words.every(isPlain) && !words.some((word) => GRAVE.test(word)) && (tool === 'git' || !words.includes('add'))
      ? words.join(' ')
      : null
  if (/^\w+\+?=/.test(tool) || isRisky(tool, args)) return null
  if (isScript(tool)) return runsAnything(tool) ? null : rule(tool)
  if (tool === 'git') return GIT.has(second) ? rule(tool, second) : null
  if (tool === 'gh') return GH.has(third) ? rule(tool, second, third) : null
  if (tool === 'docker' && [second, third].some((word) => word === 'run' || word === 'exec')) return null
  if (tool === 'yarn' && second === 'workspace') {
    const inside = ruleOf([tool, ...more])
    return inside && rule(tool, second, third, ...inside.split(' ').slice(1))
  }
  if (TWO_WORDS.has(tool) && (WRAPPERS.has(second) || (tool === 'docker' && DOCKER.has(second))))
    return third === '' || runsAnything(third) ? null : rule(tool, second, third)
  if (INTERPRETERS.has(tool) && isScript(second)) return rule(tool, second)
  if (TWO_WORDS.has(tool)) return second === '' || runsAnything(second) ? null : rule(tool, second)
  return ONE_WORD.has(tool) ? rule(tool) : null
}

/**
 * What the user would have to always allow in a project for this command to run without asking: nothing when `allowed`
 * covers it already, and null when there is no such rule. `at` is where it runs, null when nobody knows, and `folder`
 * what it has to stay in.
 */
export const missingRules = (
  line: string,
  allowed: ReadonlyArray<string>,
  folder: string,
  at: string | null = folder,
): ReadonlyArray<string> | null => {
  const parts = partsOf(line)
  if (parts === null || (at !== null && !isInside(folder, at))) return null
  // In another folder the same path is another script.
  const moves =
    at !== folder || parts.some(({ words: [tool, to = ''] }) => tool === 'cd' && resolve(folder, to) !== folder)
  if (
    moves &&
    parts.some(({ words: [tool = '', second = ''] }) => isScript(tool) || (INTERPRETERS.has(tool) && isScript(second)))
  )
    return null
  // Made anew, so that a rule from before some check was added doesn't get around it.
  const rules = parts.filter((part) => !isHarmless(part, folder)).map(({ words }) => ruleOf(words))
  return rules.every((rule) => rule !== null) ? [...new Set(rules)].filter((rule) => !allowed.includes(rule)) : null
}
