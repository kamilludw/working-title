/** Tools whose first argument says what they do. */
export const TWO_WORDS = new Set(
  'npm pnpm yarn bun npx bunx pnpx uvx git gh cargo go just make docker uv poetry dotnet mvn gradle swift bundle rake composer deno turbo nx rails mix'.split(
    ' ',
  ),
)

/** What the user said never to run, and what to do instead, which may be nothing. */
interface Rule {
  readonly command: string
  readonly instead: string
}

/** With what each takes a value. What follows those is the command. */
const WRAPPERS: ReadonlyMap<string, string> = new Map([
  ['sudo', 'CDRTUghprtu'],
  ['xargs', 'EIJLPRSadns'],
  ['env', 'CPSu'],
  ['timeout', 'ks'],
  ['nice', 'n'],
  ...'command exec nohup time builtin'.split(' ').map((name) => [name, ''] as const),
])
/** What a shell reads before a command. */
const BEFORE = new Set('if then elif else while until do ! {'.split(' '))
/** What starts no program. */
const SYNTAX = new Set('for case select function done fi esac in } [ [[ ]] :'.split(' '))
export const SHELL = /^(ba|z|da|k)?sh$/
const ASSIGNMENT = /^\w+\+?=/
/** With the tools above, these have a value that may be named like a task: a folder or a package. */
export const NAMES_PLACE = /^(-[CF]|--(filter|dir|prefix|cwd|git-dir|work-tree|project-directory))$/
/** Those and `git -c`, `make -f` and `docker compose -f`: what follows isn't the task. */
const takesValue = (option: string) => NAMES_PLACE.test(option) || /^-[cf]$/.test(option)
/** Those that run the same script with `run` before it. */
const SCRIPTS = /^(npm|pnpm|yarn|bun|turbo|composer)$/

/** What `case` compares with, up to its commands. */
const PATTERN = /(?!\s*esac\b)[^)]*\)/y

export const nameOf = (program: string) => program.replace(/^.*\//, '')

/** A command, then what that starts, and so on: `sudo rm a`, `rm a`. */
type Chain = ReadonlyArray<ReadonlyArray<string>>

const started = (words: ReadonlyArray<string>): Chain => {
  const [first] = words
  if (first === undefined) return []
  if (BEFORE.has(first) || ASSIGNMENT.test(first)) return started(words.slice(1))
  const valued = WRAPPERS.get(nameOf(first))
  if (valued === undefined) return [words]
  let at = 1
  for (let word = words[at]; word?.startsWith('-'); word = words[at]) {
    // Only looks it up.
    if (nameOf(first) === 'command' && /v/i.test(word)) return [words]
    at += /^-\w$/.test(word) && valued.includes(word.slice(1)) ? 2 : 1
  }
  // How long.
  return [words, ...started(words.slice(nameOf(first) === 'timeout' ? at + 1 : at))]
}

/** The commands that a shell reads in a line, in their own words. */
const parse = (line: string): ReadonlyArray<ReadonlyArray<string>> => {
  const found: Array<Array<string>> = []
  /** The ends of texts that begin on the next line. */
  let texts: Array<{ readonly end: string; readonly indented: boolean }> = []
  let at = 0

  const skipTexts = () => {
    for (const { end, indented } of texts)
      while (at < line.length) {
        const next = line.indexOf('\n', at)
        const row = line.slice(at, next === -1 ? line.length : next)
        at = next === -1 ? line.length : next + 1
        if ((indented ? row.replace(/^\t+/, '') : row) === end) break
      }
    texts = []
  }

  const skipPattern = () => {
    PATTERN.lastIndex = at
    if (PATTERN.test(line)) at = PATTERN.lastIndex
  }

  /** Reads commands until `close`, or the end. */
  const commands = (close: string | null) => {
    let words: Array<string> = []
    let word: string | null = null
    /** What the word that comes is, when it isn't one of the command. */
    let redirect: 'file' | 'text' | 'indented text' | null = null
    const endWord = () => {
      if (word === null) return
      if (redirect === null) {
        if (words.length === 0) found.push(words)
        words.push(word)
        if (word === 'in' && words.at(-3) === 'case' && words.slice(0, -3).every((word) => BEFORE.has(word))) {
          skipPattern()
          words = []
        }
      } else if (redirect !== 'file') texts.push({ end: word, indented: redirect === 'indented text' })
      word = redirect = null
    }
    const endCommand = () => {
      endWord()
      words = []
    }
    /** Between `[[` and `]]`, where brackets and bars start nothing. */
    const isTest = () => words.find((word) => !BEFORE.has(word)) === '[[' && (word ?? words.at(-1)) !== ']]'
    const inner = (end: string) => {
      word = `${word ?? ''}$`
      commands(end)
    }
    while (at < line.length) {
      const char = line.charAt(at++)
      if (/[(|&)]/.test(char) && isTest()) {
        endWord()
        continue
      }
      if (char === close) return endCommand()
      const rest = line.slice(at - 1, at + 2)
      if (char === '\\') {
        if (line[at] !== '\n') word = (word ?? '') + (line[at] ?? '')
        at++
      } else if (char === "'") {
        const end = line.indexOf("'", at)
        word = (word ?? '') + line.slice(at, end === -1 ? undefined : end)
        at = end === -1 ? line.length : end + 1
      } else if (rest.startsWith("$'")) {
        word ??= ''
        for (at++; at < line.length && line[at] !== "'"; at++) {
          if (line[at] === '\\') at++
          word += line.charAt(at)
        }
        at++
      } else if (char === '"') {
        word ??= ''
        while (at < line.length && line[at] !== '"') {
          const next = line.charAt(at++)
          if (next === '\\') word += line.charAt(at++)
          else if (next === '`') inner('`')
          else if (next === '$' && line[at] === '(') {
            at++
            inner(')')
          } else word += next
        }
        at++
      } else if (char === '`') inner('`')
      else if (/^[$<>]\(/.test(rest)) {
        at++
        inner(')')
      } else if (/^(&>|[<>])/.test(rest)) {
        // The number of a stream belongs to it.
        if (word !== null && /^\d$/.test(word)) word = null
        endWord()
        const [sign = ''] = /^(<<<|<<-|<<|&?>>|&>|[<>][&>|]?)/.exec(rest) ?? []
        at += sign.length - 1
        redirect = sign === '<<' ? 'text' : sign === '<<-' ? 'indented text' : 'file'
      } else if (char === '(') {
        // A list, not commands.
        const isList = word !== null && /^\w+\+?=$/.test(word)
        const before = found.length
        if (!isList) endCommand()
        commands(')')
        if (isList) found.splice(before)
      } else if (char === '#' && word === null) {
        const end = line.indexOf('\n', at)
        at = end === -1 ? line.length : end
      } else if (char === '\n') {
        endCommand()
        skipTexts()
      } else if (/^;[;&]/.test(rest)) {
        endCommand()
        at++
        skipPattern()
      } else if (/[;&|)]/.test(char)) endCommand()
      else if (/\s/.test(char)) endWord()
      else word = (word ?? '') + char
    }
    endCommand()
  }
  commands(null)

  return found
}

/** Every command that a shell would start for a line, as far as the line itself says it. */
const read = (line: string): ReadonlyArray<Chain> =>
  parse(line).flatMap((words) => {
    const chain = started(words)
    const [program = '', ...args] = chain.at(-1) ?? []
    const flag = SHELL.test(nameOf(program)) ? args.findIndex((arg) => /^-[a-z]*c$/.test(arg)) : -1
    const isLine =
      flag !== -1 && args.slice(0, flag).every((arg, at) => arg.startsWith('-') || /^-\w*o$/.test(args[at - 1] ?? ''))
    const inner = isLine ? read(args[flag + 1] ?? '') : []
    return inner.length > 0 ? inner.map((of) => [...chain, ...of]) : [chain]
  })

/** The same without what starts what. */
export const startedIn = (line: string) => read(line).flat()

const isOption = (word: string) => /^[-+]/.test(word)
const isRun = (program: string, word: string) => SCRIPTS.test(program) && /^run(-script)?$/.test(word)

/** The words before `--`, and those after it if it is there. */
const parted = (words: ReadonlyArray<string>) => {
  const end = words.indexOf('--')
  return end === -1 ? ([words, null] as const) : ([words.slice(0, end), words.slice(end + 1)] as const)
}

/** Whether a command does what the words of a rule say. */
const does = ([program = '', ...args]: ReadonlyArray<string>, [wanted = '', ...wants]: ReadonlyArray<string>) => {
  const name = nameOf(program)
  if (name !== nameOf(wanted)) return false
  const [own, after] = parted(args)
  const [rest, restAfter] = parted(wants)
  if (restAfter && !(after && restAfter.every((word) => after.includes(word)))) return false
  if (!rest.filter(isOption).every((option) => own.some((arg) => arg === option || arg.startsWith(`${option}=`))))
    return false
  const tasks = rest.filter((word) => !isOption(word))
  const wantedTasks = tasks.filter((word, index) => index === tasks.length - 1 || !isRun(name, word))
  let at = 0
  return wantedTasks.every((task) => {
    for (; at < own.length; at++) {
      const word = own[at] ?? ''
      const before = own[at - 1] ?? ''
      if (TWO_WORDS.has(name) && NAMES_PLACE.test(before) && !rest.includes(before)) continue
      if (word === task) {
        at++
        return true
      }
      // After an option it may be the value of that.
      if (!isOption(word) && !isOption(before) && !isRun(name, word)) return false
    }
    return false
  })
}

/** The rule that a line breaks, if it is sure to. */
export const refusedBy = <A extends Rule>(rules: ReadonlyArray<A>, line: string): A | null => {
  if (rules.length === 0) return null
  const commands = startedIn(line)
  return rules.find(({ command }) => commands.some((words) => does(words, parse(command)[0] ?? []))) ?? null
}

/** Whether what the user typed names a command, and only one. */
export const isRule = (command: string) => {
  const [words, ...more] = parse(command)
  const first = words?.[0] ?? ''
  return more.length === 0 && /^[\w./@~]/.test(first) && !BEFORE.has(first) && !ASSIGNMENT.test(first)
}

/** Why a line didn't run: for its agent, or for the user. */
export const refusal = ({ command, instead }: Rule, whose: 'Your' | 'The user’s') => {
  const words = instead.trim()
  const then = words === '' ? '' : ` Instead: ${words}${/[.!?…]$/.test(words) ? '' : '.'}`
  return `${whose} rule: never run “${command}”.${then} Nothing in this line ran.`
}

const PLAIN = /^[\w@][\w@.:/+-]*$/
const MOST = 5
/** What a rule could name of a line: its first programs, each with its task where that says what it does. */
export const commandsIn = (line: string): ReadonlyArray<string> => {
  const names = read(line).flatMap((chain) => {
    const [program = '', ...args] = chain.at(-1) ?? []
    const name = nameOf(program)
    if (!PLAIN.test(name) || SYNTAX.has(name)) return []
    const task = args.find((word, at) => !isOption(word) && !takesValue(args[at - 1] ?? '') && !isRun(name, word))
    return [TWO_WORDS.has(name) && task !== undefined && PLAIN.test(task) ? `${name} ${task}` : name]
  })
  return [...new Set(names)].slice(0, MOST)
}
