import { basename, isAbsolute, resolve } from 'node:path'
import { isInside } from './files/paths.ts'

/** Tools whose first argument says what they do. */
const TWO_WORDS = new Set(
  'npm pnpm yarn bun npx bunx pnpx uvx git gh cargo go just make docker uv poetry dotnet mvn gradle swift bundle rake composer deno turbo nx rails mix'.split(
    ' ',
  ),
)
/** Arguments of those that only say that something else follows. */
const WRAPPERS = new Set('run run-script exec x dlx tool compose workspace pip nuget cache self'.split(' '))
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
  ...'env sudo xargs eval command time nohup ssh npm npx pnpm pnpx yarn bunx uvx ipython cross-env cross-env-shell dotenv dotenvx env-cmd concurrently nodemon irb pry execa shx zx jiti vite-node esno babel-node swc-node ts-node-dev tsimp onchange chokidar tsc-watch start-server-and-test'.split(
    ' ',
  ),
])
/** They start what follows, be it a program or, for some, a script of the project. */
const RUNNERS = new Set('npm pnpm yarn bun npx bunx pnpx uvx uv poetry bundle composer'.split(' '))
/** With these it is a program for sure, not a script that may have the same name. */
const RUNS_PROGRAM =
  /^((npx|bunx|pnpx|uvx) |(npm|pnpm|yarn|bun|bundle|composer) (exec|x|dlx) |(uv|poetry) run |go tool )/
/** After these there is always a program of the project, whatever its name. */
const RUNS_OWN = /^(go|swift|mix|deno) run /
/** What npm does that neither installs nor publishes. It also takes shortened and misspelt names for those. */
const NPM = new Set(
  'run run-script test t tst start stop restart exec x ls list la ll outdated view info show why explain query audit fund doctor ping root prefix pack cache help search'.split(
    ' ',
  ),
)
/** What git does that no argument turns into something else. Not `branch` or `tag`, say, which delete too. */
const GIT = new Set(
  'add blame cat-file cherry-pick commit describe diff fetch grep log ls-files ls-tree merge-base pull rev-list rev-parse revert shortlog show status'.split(
    ' ',
  ),
)
/** What only reads on GitHub, of a pull request, a run or anything else. */
const GH = new Set(['view', 'list', 'status', 'checks', 'diff', 'watch'])
/** What Docker does that loses nothing, changes no other machine and runs nothing in a container of its own accord. */
const DOCKER_SAFE =
  /^((compose )?(build|images|logs|port|ps|pull|start|stats|stop|restart|top|version|wait|events)|info|inspect|history|diff|search|compose (up|down|config|ls|watch|volumes)|(builder|buildx|container|context|image|manifest|network|plugin|system|volume) (ls|list|inspect|logs|df|du|info|show|build|top|stats|port|diff)|image history)$/
/** Things of Docker's that the next word does something to. */
const DOCKER = new Set('builder buildx container context image manifest network plugin system volume'.split(' '))
/** Every argument of these can be one more thing to do. */
const TASKS = new Set('make just rake gradle gradlew mvn mvnw turbo nx'.split(' '))
/** Tools whose tasks the project writes itself. What turbo and nx run are scripts of its packages. */
const OWN_TASKS = /^(make|just|rake|gradlew?|mvnw?|rails)$/
/** Options of Gradle and Maven that take no value and change nothing of what a task does. */
const HOW_IT_RUNS =
  /^(-q|-B|-ntp|-DskipTests|--(quiet|batch-mode|no-transfer-progress|no-daemon|info|stacktrace|console=plain))$/
/** One dash or more is the same to them. */
const NODE = /^(-C|-+(scr|pref|node-o|user|glob|dir|cwd))/
/** Options that run another program, write or work anywhere, or lose something. Many tools accept them shortened. */
const RISKY: ReadonlyMap<string, RegExp> = new Map([
  // A plus before a branch is `--force` for that one.
  ['git', /^(\+|-[a-zA-Z]*(O|f$)|--(op|ou|upl|ex(?![acip])|forc|f(or?)?$))/],
  ['go', /^--?(exec|toolexec|vettool|overlay|modfile|o|C|(test\.)?(\w+profile|trace|outputdir))(=|$)|-ext(ld|ar)/],
  ['make', /^-[^-]*[fCIE]|^--(e|f|ma|di|inc)|=/],
  ['cargo', /^--(config|manifest-path)/],
  ['docker', /^(-v|-o|--volumes|--output|--push)/],
  // It takes several letters at once, also after two dashes, and `C` is another folder.
  ['npm', new RegExp(`${NODE.source}|^-+[?BCDEHLOPSacdfghlmnpqsvwy]*C[?BCDEHLOPSacdfghlmnpqsvwy]*(=|$)`)],
  ['pnpm', NODE],
  ['yarn', NODE],
  ['bun', new RegExp(`${NODE.source}|^-[cr]|^--(config|preload|require|import|reporter-outfile|coverage-dir)`)],
  // These run any command, or bring in code.
  ['nx', /^(e|exec|watch|migrate|import|connect)$/],
  ['rake', /^-[^-]*[eEfgGIpRr]|^--(e|l|ra|re|sy)|^\w+=/],
])
/** Options of the tools that do one thing with which they load code or settings from any file, or write to one. */
const LOOSE: ReadonlyMap<string, RegExp> = new Map([
  [
    'eslint',
    /^-[a-z]*[cfo]|^--(config|format|rulesdir|resolveplugins|plugin|parser|outputfile|cachefile|cachelocation)/,
  ],
  ['prettier', /^--(config|plugin|cachelocation)/],
  // It also reads its options from a file.
  ['tsc', /^@|^--(out|declarationdir|tsbuildinfofile|generatetrace|generatecpuprofile)/],
  [
    'vitest',
    /^-[a-z]*[cr]|^--(config|root|dir|globalsetup|setupfiles|reporter|outputfile|coverage.reportsd|coverage.custom|environment$|pool$|.*execargv|sequence.sequencer|typecheck.checker|browser.provider|diff$|attachmentsdir|fsmodulecachepath)/,
  ],
  [
    'jest',
    /^-[a-z]*c|^--(config|root|globalsetup|globalteardown|setupfiles|reporters|outputfile|coveraged|env$|testenvironment$|runner|testrunner|transform$|resolver|preset|testsequencer|snapshotserializers|watchplugins|testresultsproc|cachedir)/,
  ],
  ['playwright', /^-[a-z]*[co]|^--(config|reporter|output)/],
  ['pytest', /^-[a-z]*[pco]|^--(rootdir|confcutdir|junit|overrideini|basetemp|logfile|pastebin)/],
  ['ruff', /^-[a-z]*o|^--(config|outputfile)/],
  ['biome', /^--(configpath|reporter|log)/],
  // It accepts the start of an option too.
  ['mypy', /^--(config|pythone|installt|junit|customt|shadow|.*report)/],
  ['pyright', /^--(pythonpath|venvpath)/],
  ['rspec', /^-[a-z]*[rfoIO]|^--(require|format|out|options)/],
  ['rubocop', /^-[a-z]*[rcfo]|^--(require|config|format|out|plugin)/],
  ['phpunit', /^-[a-z]*[cd]|^--(configuration|bootstrap|log|coverage|extension|testdox.)/],
  [
    'xcodebuild',
    /^--(xcconfig|cc|cplusplus|ld|ldplusplus|swiftexec|libtool|exportarchive|exportnotarizedapp|allowprovisioningupdates)$/,
  ],
  ['swiftlint', /^--(config|output|reporter)/],
  ['golangci-lint', /^-[a-z]*c|^--(config|out)/],
  ['shellcheck', /^--rcfile/],
  ['gofmt', /^--cpuprofile/],
  ['rustfmt', /^--config/],
])
/** Settings files where everybody looks for them. The project was trusted with those. */
const USUAL =
  /^(\.\/)?(tsconfig[\w.-]*\.json|(eslint|prettier|vite|vitest|jest|playwright)\.config\.[\w.-]+|\.(eslint|prettier)rc[\w.-]*|pyproject\.toml|(pytest|mypy|tox)\.ini|\.?ruff\.toml|\.(rubocop|swiftlint|golangci)\.ya?ml|phpunit\.xml(\.dist)?)$/
/** Where caches go. Anywhere else one could replace a file. */
const CACHES = /^(\.\/)?(node_modules\/|\.(eslint|prettier)cache$)/
/** After `--` they have paths, or what goes to the script. */
const ENDS_OPTIONS = new Set(['git', 'npm', 'pnpm', 'yarn', 'bun', 'turbo', 'nx'])
/** What can't be taken back, reaches others or brings in code of others: those are asked each time. */
const GRAVE =
  /^(publish|push|reset|clean|config|merge|delete|remove|rm|api|auth|login|logout|secret|deploy|upload|destroy|prune|checkout|restore|rebase|stash|create|comment|edit|review|close|reopen|install|uninstall|i|ci|update|upgrade)$/
/** The same as a part of a name, as in `db:drop`. Fewer, as `test:ci` and `build:clean` are harmless. */
const GRAVE_PART =
  /^(deploy|publish|unpublish|release|push|drop|destroy|del|delete|erase|kill|rimraf|fkill|nuke|prune|purge|reset|truncate|yank)$/i
/** What other tools call it when they install, or run whatever follows. */
const GRAVE_COMMAND =
  /^(pnpm (up|un|it|install-test|set|link|ln|unlink|runtime|with|approve-builds|rebuild|rb|dedupe|patch-commit|version|pkg|self-update|setup)|(pnpm|yarn) (access|adduser|deprecate|dist-tags?|hook|org|owner|profile|star|tag|team|token|trust|undeprecate|unstar)|yarn (up|global|set|link|unlink|dedupe|rebuild|patch-commit|plugin|unplug|policies|pnpify|self-update|upgrade-?interactive|version|workspaces (foreach|focus))|bun (a|c|link|unlink|patch|repl|pm (?!(ls|bin|hash)( |$))\S+)|go get|cargo (watch|binstall|script|owner)|uv (pip )?sync|poetry ((self )?sync|shell)|mix (do|cmd|\w+\.(get|update|install|uninstall)|hex\.(owner|retire|user|organization|config)|profile\.\w+)|dotnet (dev-certs|dnx|fsi|nuget locals|package|reference|script|store|user-secrets|watch|workload)|swift (package|package-registry|repl|sdk)|deno (repl|sandbox|jupyter|approve-scripts)|(uv|dotnet) tool run)( |$)/i
/** Deno's own commands with any settings, code to load first, or code from elsewhere. */
const DENO_LOOSE =
  /^deno (?!run |task |x )\S+ (.* )?(-c|--(config|import-map|preload|import|require|plugin)|(https?|npm|jsr):)/
/** What Bundler does that neither installs nor runs any code. It takes the start of every other name too. */
const BUNDLE = new Set('exec check doctor help info licenses list outdated platform show version'.split(' '))
/**
 * Programs that publish or reach others, some of them when they are given nothing. Those of a cloud say what they do
 * only after the service, which is as far as a rule goes.
 */
const REACHES_OTHERS =
  /^(aws|awscli|az|gcloud|vercel|now|np|surge|gh-pages|netlify|heroku|typeorm query|ngrok|localtunnel|pulumi up|cdk (watch|bootstrap|import|gc)|eas (submit|build)|lerna version|sentry-cli|wrangler (kv|r2|d1))( |$)/
/** The same for the tasks of a script or of a program that nobody knows: what loses data or runs anything. */
const GRAVE_TASK =
  /^(dbshell|console|repl|eval|exec|execute|run-operation|apply|down-to|rm|remove|(\S+:)?(down|undo|redo)(:all)?)$/i
const GRAVE_TASK_PART = /^(shell|tinker|flush|wipe|fresh|downgrade|rollback|revert)$/i
/** Options with which any task of such a one is grave. dbt also has a letter for the first. */
const GRAVE_OPTION = /^--?(full-refresh|auto-approve)(=|$)/
/** What a migration goes to when it may go back: before the first, or to a number or a date. Nothing tells which way. */
const GOES_BACK = /^(-[dt]|--?[\w-]+=)?(zero|first|prev|current-\d+|(0|\d{4}).*)$/
/** The task that takes such a one, also for all tenants in Django. Doctrine and Phinx take the start of its name too. */
const MIGRATE = /(migrate(_schemas)?|(^|:)m[igrat]*)$/
const goesBack = (task: string, args: ReadonlyArray<string>) =>
  MIGRATE.test(task) && args.some((arg) => GOES_BACK.test(arg))
/** What can be nothing but a task, also after an option, where most words are its value. */
const SURE_TASK = /^(run|build|seed|snapshot|migrate|load|import|sync|start|up)(?![a-z])/i
/** An option that may take the next word as its value. */
const TAKES_VALUE = /^--?[^-=][^=]*$/
/** Folders that tools are often given after their options. */
const FOLDER = /^(src|lib|tests|docs)$/
/** A task and a word of `GRAVE` after it that is only the name of a test or of a part of the project. */
const NAMES_PART = /^(test \S+|\S+ (api|auth|config|comment|review|secret|i|ci))$/
/** Of tools whose first argument says what they do: those where that has tasks of its own. */
const HAS_TASKS =
  /^(cargo (?!(b|bench|build|c|check|clippy|d|doc|fetch|fix|fmt|metadata|r|run|rustc|rustdoc|t|test|tree|version) )|dotnet ef |poetry (env|source) )/
/** What Laravel's artisan calls those that lose data, install, or run any query. */
const ARTISAN = /^(db|migrate:refresh|queue:clear|install:.*|.*:install)$/
/** Python's way to start a tool that is judged by itself. Anything else after `-m`, or before it, may be any code. */
const PYTHON_MODULE = /^((uv|poetry) run )?((\.\/)?\.?venv\/bin\/)?python3? -m (pytest|mypy|ruff)$/
/** What Rails does with any code, template or query. */
const RAILS_ANYTHING = /^(runner|r|console|c|dbconsole|db|query|new|plugin|d)$/
/** Tasks of Rails that replace what is in the database, which their names don't say. */
const REPLACES_DB = /^db:((schema|structure|fixtures):load|setup|seed:replant|migrate:redo|environment:set)/
/** Its own commands whose options look like those of rake, which gets nearly all the rest. */
const RAILS_OWN = /^(test(:\w+)?|t|routes|server|s|generate|g|notes)$/
/** What Composer calls it. It takes any start of these too. */
const COMPOSER =
  'require update upgrade install reinstall remove uninstall global config create-project self-update selfupdate'.split(
    ' ',
  )
/** The real ones, which install when they are given nothing. */
const INSTALLS_BARE = /(^|\/)\.?bin\/(bundle|composer|yarn)$/
/** Options with the name of a test, a package or a task to leave out after them, not of one to run. */
const NAMED =
  /^(\S+ --(tests|filter|projects)|turbo -F|nx -p|mvnw? -pl|gradlew? (-x|--exclude-task)|rails (-n|--name))$/
/** The same for programs that nobody knows. */
const SELECTS = /^(\S+ --(select|exclude|filter)|dbt -s)$/
/** With these nx takes tasks anywhere. After a task of its own it takes a project. */
const NX_TASKS = /^(-|(run|run-many|affected)$)/

/** Nothing in it means anything to a shell, a pattern or a path outside. */
const isPlain = (word: string) =>
  /^[\w@./:+=-]+$/.test(word) && !word.startsWith('-') && !word.split('/').includes('..')
const isScript = (word: string) => word.includes('/') && !isAbsolute(word)
/** Also in the folder itself, where runners and interpreters look for it. */
const isScriptFile = (word: string) => /\.(py|[cm]?[jt]sx?)$/.test(word)

/**
 * Whether a shell could turn a word into an option, or a path out of the folder: the names of files are the project's,
 * and `*` also stands for one called `--output=x`. So does `^x` where zsh was told to. `=zsh` is where that program is,
 * also with empty quotes before it.
 */
const isWild = (written: string, word: string) =>
  /^(''|"")*[=^]/.test(written) || (isPattern(written) && /^([-@*?[]|\w+=)|(^|\/)\.{1,2}[*?[]/.test(word))
const isPattern = (written: string) => /[*?[^~]/.test(written.replace(/'[^']*'|"[^"]*"/g, ''))

/** Whether a pattern could stand for a file called `deploy` or `x:main`, where that is one more thing to do. */
const mayNameTask = (words: ReadonlyArray<string>, written: string) => {
  const isKnown = [words, startedBy(words)].some(
    ([tool = '']) => HARMLESS.test(tool) || tool === 'git' || ONE_WORD.has(programOf(tool)),
  )
  const isTasks = words.some((word) => TASKS.has(programOf(word))) || /^git (fetch|pull) /.test(`${words.join(' ')} `)
  return isPattern(written) && (isTasks || (!isKnown && !written.includes('/')))
}

interface Part {
  readonly words: ReadonlyArray<string>
  /** Whether it reads what the part before it prints. */
  readonly piped: boolean
}

/** Where options end, or -1. Right after an option, `--` may be the value of that, and more of them follow. */
const endOfOptions = (words: ReadonlyArray<string>) =>
  words.findIndex((word, index) => word === '--' && !words[index - 1]?.startsWith('-'))

/**
 * A commit's message given in the line itself, up to the first line that is just the marker. In quotes the marker makes
 * a shell take all of it as it stands. Nothing else may follow on the first line, as that would be part of the command.
 */
const MESSAGE = /<<'(\w+)'\n(?:.*\n)*?\1(?=\n|$)/y
const readsMessage = (words: ReadonlyArray<string>) => /^git commit (.* )?(-F -|--file=-)$/.test(words.join(' '))

/** The commands in a line, or null when it has anything that isn't plain: then nobody can tell what it does. */
export const partsOf = (line: string): ReadonlyArray<Part> | null => {
  const parts: Array<{ words: Array<string>; piped: boolean }> = [{ words: [], piped: false }]
  // A `~` only counts as in `HEAD~1`: before a word it is somebody's home.
  const token =
    /(?:(2>&1|2>\/dev\/null)(?=[\s|;]|$)|(&&|\|\||[|;]|\n[ \t\n]*)|((?:'[^']*'|"[^"$`\\!]*"|[^\s'"$`\\!(){}<>#~;&|]|(?<=[\w^~])~(?=\d*([\s.:^~;&|]|$)))+))[ \t]*/y
  // Spaces after a last line stay: with them it isn't the end of a message.
  const text = line.replace(/^[ \t\n]+|\n[ \t\n]*$/g, '')
  while (token.lastIndex < text.length) {
    MESSAGE.lastIndex = token.lastIndex
    if (readsMessage(parts.at(-1)?.words ?? []) && MESSAGE.test(text)) {
      token.lastIndex = MESSAGE.lastIndex
      continue
    }
    const [found, silenced, separator, word] = token.exec(text) ?? []
    if (found === undefined) return null
    if (separator !== undefined) parts.push({ words: [], piped: separator === '|' })
    else if (silenced === undefined && word !== undefined) {
      const words = parts.at(-1)?.words ?? []
      const meant = word.replace(/'([^']*)'|"([^"]*)"/g, (_, single, double) => single ?? double)
      const isPath = words[0] === 'git' && endOfOptions(words) !== -1
      if (!isPath && (isWild(word, meant) || mayNameTask(words, word))) return null
      // It would show the names of files outside the folder. Paths of other tools are looked at later.
      if (words[0] === 'echo' && isPattern(word) && /^\/|\.\./.test(meant)) return null
      words.push(meant)
    }
  }
  return parts.every(({ words }) => words.length > 0) ? parts : null
}

/**
 * Whether a line may send output to a file. Quotes only count where it is plain which ones belong together: not from
 * the first text on in which a shell fills something in, as that may have quotes of its own. Any space but the usual
 * ones is part of the file's name.
 */
export const mayFillFile = (line: string) =>
  />(?!(&\d|[ \t]*\/dev\/null)(?![^ \t\n;|&]))/.test(
    /[\\#\n]/.test(line) ? line : line.replace(/'[^']*'|"[^"$`]*"|("[\s\S]*)/g, "''$1"),
  )

/** Words after these are texts and files. */
const HARMLESS = /^(echo|true|pwd|head|tail|grep|wc|cat)$/
/** Changes nothing and shows nothing from outside the folder. */
const isHarmless = ({ piped, words }: Part, folder: string) => {
  const [tool = '', ...args] = words
  if (tool === 'cd') {
    const [to = '', ...more] = args
    return to !== '' && !to.startsWith('-') && more.length === 0 && isInside(folder, resolve(folder, to))
  }
  if (tool === 'echo' || tool === 'true' || tool === 'pwd') return true
  return piped && HARMLESS.test(tool) && !args.some((arg) => /\/|\.\./.test(arg))
}

/** Every folder that a line goes to, when it starts in `at`. */
export const foldersOf = (line: string, at: string) => [
  at,
  ...(partsOf(line) ?? []).flatMap(({ words: [tool, to = ''] }) => (tool === 'cd' ? [resolve(at, to)] : [])),
]

/** Options of `git fetch` and `git pull` that are sure not to take the next word as their value. */
const FLAG = /^(-[apqtv]+|--(all|rebase|ff|ff-only|prune|tags|quiet|verbose|autostash|no-[\w-]+|[\w-]+=.*))$/
/** What a server keeps the code of pull requests under, also of those from forks. */
const PULL_REQUEST = /^(refs\/)?(pull|merge-requests)\/\d+\//
/** Whether git gets code from anywhere but `origin`: any other word may be a folder that came with a commit. */
const isForeign = ([command = '', ...args]: ReadonlyArray<string>) => {
  if (!/^(fetch|pull)$/.test(command)) return false
  // It reads what to fetch from the part before it.
  if (args.some((arg) => arg.startsWith('--std'))) return true
  const from = args.findIndex((arg) => !arg.startsWith('-'))
  if (from === -1) return false
  return (
    args[from] !== 'origin' ||
    !args.slice(0, from).every((arg) => FLAG.test(arg)) ||
    args.some((arg) => /:/.test(arg) || PULL_REQUEST.test(arg))
  )
}

/** Scripts that are given names of tests or of parts of the project. */
const ABOUT_TESTS = /^(t|tst|test|e2e|lint)\b/
const NPM_SCRIPTS = /^(run|run-script|t|tst|test|start|stop|restart)$/
/**
 * What follows `npm pack` when it is sure to name no package, whose scripts would run. After any other option nobody can
 * tell: `--cache` takes the next one as its value, and `--json=x` packs `x`.
 */
const PACKS_OWN =
  /^( --(json|dry-run|silent|ignore-scripts|workspaces|include-workspace-root)| -ws| (-w|--workspace|--pack-destination)[ =][^\s-]\S*)*$/
/** Whether npm would run a package or a program that isn't the one it seems to be about. */
const isStrangers = ([command = '', ...args]: ReadonlyArray<string>) => {
  if (NPM_SCRIPTS.test(command)) return false
  if (command === 'pack' && !PACKS_OWN.test(args.map((arg) => ` ${arg}`).join(''))) return true
  const end = endOfOptions(args)
  const isExec = command === 'exec' || command === 'x'
  const risky = isExec ? ['package', 'registry', 'cache', 'git'] : ['git', 'browser']
  return (end === -1 ? args : args.slice(0, end)).some((arg) => {
    const [, name = ''] = /^-+([^=]*)/.exec(arg) ?? []
    // It accepts the start of a name too. One letter is something else.
    return (name.length > 1 && risky.some((option) => option.startsWith(name))) || (isExec && name.includes(':'))
  })
}

/** The name of a program, without its folder and version. */
const programOf = (word: string) => basename(word).replace(/(?<=.)@.*/, '')
const runsAnything = (word: string) => RUNS_ANYTHING.has(programOf(word))
/** A file of tests: what it is about says nothing of what it does. */
const TESTS = /(^|\/)test_\w+\.\w+$|[._-](test|spec)\.\w+$/
/** Gradle's `assembleRelease` only builds one, but `buildAndRelease` does more. */
const BUILDS_RELEASE =
  /((?:^|:)(?:assemble|build|bundle|compile|connected|install|lint|package|test)\w*)(?<!And)Release/
/** Between the words of a name, also of one like `dropDb`. */
const BETWEEN = /[^a-zA-Z]+|(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/
/** Whether a name says that it does something grave. Of a file only its own name counts, not that of its folder. */
const isGrave = (name: string) =>
  !TESTS.test(name) &&
  (/\.\w+$/.test(name) ? basename(name) : name)
    .replace(BUILDS_RELEASE, '$1')
    .split(BETWEEN)
    .some((part) => GRAVE_PART.test(part))
const isRisky = (tool: string, written: ReadonlyArray<string>) => {
  const name = programOf(tool)
  // To npm `--no-package=x` is `--package=x`.
  const args = name === 'npm' ? written.map((arg) => arg.replace(/^-+(no-)+(?=.)/i, '--')) : written
  if ((name === 'git' && isForeign(args)) || (name === 'npm' && isStrangers(args))) return true
  const end = ENDS_OPTIONS.has(name) ? endOfOptions(args) : -1
  const options = end === -1 ? args : args.slice(0, end)
  if (TASKS.has(name)) {
    if (args.some((arg) => GRAVE.test(arg))) return true
    const tasks = (name === 'nx' && !NX_TASKS.test(options[0] ?? '') ? options.slice(0, 1) : options).map((arg) =>
      arg.replace(/^--targets?=/, ''),
    )
    if (
      tasks.some((task, index) => !task.startsWith('-') && !NAMED.test(`${name} ${tasks[index - 1]}`) && isGrave(task))
    )
      return true
  }
  if (name === 'rails' && RAILS_ANYTHING.test(args.find((arg) => !arg.startsWith('-')) ?? '')) return true
  if (/^(rails|rake)$/.test(name) && args.some((arg) => REPLACES_DB.test(arg))) return true
  // Its other arguments are files and names.
  if (name === 'rails' && args.some((arg) => /^\w+:\w/.test(arg) && isGrave(arg))) return true
  const risky = RISKY.get(name === 'rails' && !RAILS_OWN.test(args[0] ?? '') ? 'rake' : name)
  return options.some((arg) => risky?.test(arg))
}

/** An option as the tables have it, as tools differ in how much of its spelling they mind. */
const spelling = (arg: string) => {
  const [name = ''] = arg.split('=', 1)
  return `--${name.replace(/^-+/, '').replaceAll('-', '').toLowerCase()}`
}
/** Whether a tool gets an option of `LOOSE` with anything but a usual settings file or the name of something installed. */
const isLoose = (tool: string, args: ReadonlyArray<string>) => {
  const loose = LOOSE.get(programOf(tool))
  return args.some((arg, index) => {
    if (!loose || !/^[-@]|^\w+=/.test(arg)) return false
    if (!loose.test(arg.startsWith('--') ? '' : arg) && !loose.test(spelling(arg))) return false
    const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : (args[index + 1] ?? '')
    if (/^(-c|--config(-file|uration)?)(=|$)/.test(arg)) return !USUAL.test(value)
    if (/^--cache-/.test(arg)) return !CACHES.test(value)
    if (/^(-f|--(format|reporters?|plugin|pool|env(ironment)?|test-?[eE]nvironment|preset))(=|$)/.test(arg))
      return !/^[a-z][\w-]*$/i.test(value)
    return !(arg === '-p' && value.startsWith('no:'))
  })
}
/** Whether an argument has a path in it that isn't plainly in the folder. */
const leaves = (arg: string, folder: string) =>
  [arg, arg.replace(/^-\w/, ''), ...arg.split(/[=,]|:(?!\/\/)/)].some(
    (path) =>
      /^(~|file:)/i.test(path) || path.split('/').includes('..') || (isAbsolute(path) && !isInside(folder, path)),
  )
/** Those that reach further have tables of their own. */
const REACH = new Set(['git', 'gh'])

/** The name of a package, not a pattern, a folder or what depends on it. */
const PACKAGE = /^(@[\w-]+\/)?\w[\w-]*(\.[\w-]+)*$/
/** How many of pnpm's arguments only say in which packages to run the rest. */
const packagesIn = (args: ReadonlyArray<string>): number => {
  const [first = '', second = ''] = args
  const named = first.startsWith('--filter=') && PACKAGE.test(first.slice('--filter='.length))
  const isPair = /^(-F|--filter)$/.test(first) && PACKAGE.test(second)
  const count = isPair ? 2 : named || /^(-r|--recursive)$/.test(first) ? 1 : 0
  return count && count + packagesIn(args.slice(count))
}
/** Options that add packages, which pnpm also takes after its own commands. */
const MORE_PACKAGES = /^-[a-zA-Z]*[Fw]|^-+(filter|include-w|w$|workspace-r)/

/** The one script for which plain pnpm does that too: what follows any other goes to the script. */
const PNPM_TEST = /^t(e?st)?$/
/** The same for every package. */
const ALL_PACKAGES = /^-[a-zA-Z]*r|^-+rec(u|$)/

/** What a runner starts, with its arguments. */
const startedBy = ([tool = '', ...args]: ReadonlyArray<string>) => {
  if (tool === 'deno' && args[0] === 'task') return args.slice(1)
  if (!RUNNERS.has(tool)) return []
  return WRAPPERS.has(args[0] ?? '') ? args.slice(1) : args
}
const isSelected = (program: string, args: ReadonlyArray<string>, index: number) =>
  SELECTS.test(`${program} ${args[index - 1]}`)
/** Whether these start a script of the project, or a program under the same name: nobody can tell which. */
const isScriptOrProgram = ([tool = '', first = '', second = '']: ReadonlyArray<string>) => {
  const isRun = /^run(-script)?$/.test(first)
  if ((tool === 'deno' && first === 'task') || (tool === 'composer' && isRun)) return true
  if (!/^(npm|pnpm|yarn|bun)$/.test(tool)) return false
  // Bun runs files too, which are judged by themselves.
  if (tool === 'bun' && isScript(isRun ? second : first)) return false
  return isRun || NPM_SCRIPTS.test(first) || !(NPM.has(first) || WRAPPERS.has(first) || first === 'workspaces')
}
/** Whether an argument of such a one is a grave task or option. */
const hasGrave = (program: string, args: ReadonlyArray<string>) =>
  args.some(
    (arg, index) =>
      isGraveOption(arg) ||
      (isTask(arg) &&
        !isSelected(program, args, index) &&
        (isGraveTask(arg) || (GRAVE.test(arg) && !NAMES_PART.test(`${program} ${arg}`)))),
  )
/** Without the names of packages that npm takes, up to `--`, after its own option for them. */
const withoutWorkspaces = (args: ReadonlyArray<string>) => {
  const end = args.indexOf('--')
  return args.filter((_, index) => (end !== -1 && index >= end) || !/^(-w|--workspace)$/.test(args[index - 1] ?? ''))
}
/** Whether what a runner starts would be asked if it stood there by itself. Of a program nobody knows, names tell. */
const startsGrave = (words: ReadonlyArray<string>) => {
  const [started = '', ...args] = startedBy(words)
  const program = programOf(started)
  if (REACHES_OTHERS.test([program, ...args].join(' '))) return true
  if (TASKS.has(program)) return isRisky(started, args)
  if (TWO_WORDS.has(program)) return args.length > 0 && ruleOf([program, ...args]) === null
  if (ONE_WORD.has(program)) return false
  if (RUNS_PROGRAM.test(words.join(' ')))
    return args.some((arg, index) => !arg.startsWith('-') && !isSelected(program, args, index) && isGrave(arg))
  const given = words[0] === 'npm' ? withoutWorkspaces(args) : args
  if (!isScriptOrProgram(words) || ABOUT_TESTS.test(started)) return false
  return goesBack(started, given) || hasGrave(started, given)
}

const ruleFrom = (words: ReadonlyArray<string>) =>
  words.every(isPlain) && !words.some((word) => GRAVE.test(word)) && (words[0] === 'git' || !words.includes('add'))
    ? words.join(' ')
    : null

/** Not a file, a number or an option. */
const isTask = (arg: string) => /^[a-z][\w:+-]*$/i.test(arg)
const isGraveTask = (task: string, between = BETWEEN) =>
  isGrave(task) || GRAVE_TASK.test(task) || task.split(between).some((part) => GRAVE_TASK_PART.test(part))
/** `--release` is how something is built, `--push-state` a browser's history, and a cache fills itself again. */
const HARMLESS_OPTION =
  /^(no-|drop[:-](console|debugger|labels)$|(release|push-state)$|(delete|drop|flush|prune|purge|reset|wipe)(-c|C)ache$)/
/** The same for an option by its name. */
const isGraveOption = (arg: string) => {
  const [, name = ''] = /^--?([^-=][^=]+)/.exec(arg) ?? []
  return !HARMLESS_OPTION.test(name) && isGraveTask(name)
}
/** The rule for a script or program that nobody knows, `start`, which goes with the task it is given. */
const ruleWithTask = (start: ReadonlyArray<string>, args: ReadonlyArray<string>): string | null => {
  const program = programOf(start.at(-1) ?? '')
  if (REACHES_OTHERS.test([program, ...args].join(' '))) return null
  if (args.some((arg) => GRAVE_OPTION.test(arg) || isGraveOption(arg) || (program === 'dbt' && /^-[a-z]*f/.test(arg))))
    return null
  const [first = ''] = args
  // As with `cargo test`, the rest are names of tests.
  if (program === 'nextest' && first === 'run') return ruleFrom([...start, first])
  if (goesBack(first, args)) return null
  const tasks = args.filter((arg, index) => isTask(arg) && !isSelected(program, args, index))
  // After a task, `fresh_orders` is the name of a test or a model.
  if (tasks.some((task) => isGraveTask(task, isTask(first) && task !== first ? /[^a-zA-Z_]+/ : undefined))) return null
  if (!isTask(first)) {
    // The rule can't name a task that comes after options.
    const hasTask = args.some(
      (arg, index) =>
        isTask(arg) &&
        (SURE_TASK.test(arg) || GRAVE.test(arg) || !(TAKES_VALUE.test(args[index - 1] ?? '') || FOLDER.test(arg))),
    )
    return first.startsWith('-') && hasTask ? null : ruleFrom(start)
  }
  // It may hand the rest to that, as Laravel's `sail` does.
  if (isArtisan(first) || (args.length > 1 && (TWO_WORDS.has(first) || ONE_WORD.has(first)))) {
    const inside = ruleOf(args)
    return inside && ruleFrom([...start, ...inside.split(' ')])
  }
  // Some have groups of tasks: `flask db migrate` only writes a file, `flask db upgrade` changes the database.
  if (tasks.some((task) => GRAVE.test(task) && !NAMES_PART.test(`${first} ${task}`))) return null
  return runsAnything(first) || (program === 'coverage' && first === 'run') ? null : ruleFrom([...start, first])
}

/** Also one with its project (`:app:x`), its plugin (`org.x:plugin:1.2:x`), or arguments (`x[2]`, `x@id`) in it. */
const isGraveFurther = (arg: string) => {
  const task = arg.replace(/[[@].*/, '')
  return isTask(task.replace(/^(?!-)([\w.-]*:)+(?=[a-z])/i, '')) && isGraveTask(task)
}

/** The rule for a tool of `OWN_TASKS`, `start`, which goes with the first task it is given. */
const ruleWithOwnTask = (start: ReadonlyArray<string>, args: ReadonlyArray<string>) => {
  if (args.every((arg) => arg.startsWith('-'))) return ruleFrom(start)
  const skips = /^(gradle|mvn)w?$/.test(programOf(start.at(-1) ?? ''))
  const [task = '', ...rest] = args.slice(args.findIndex((arg) => !(skips && HOW_IT_RUNS.test(arg))))
  // `just run` may run whatever follows. To Gradle and Maven that is an option or one more task.
  const isWhole = !WRAPPERS.has(task) || (skips && rest.every((arg) => arg.startsWith('-')))
  const named = isWhole ? [task] : [task, ...rest.slice(0, 1)]
  if (goesBack(named.at(-1) ?? '', rest)) return null
  const tool = programOf(start.at(-1) ?? '')
  // Each further word can be one more task, but not to Rails' own commands. Rake may have one called `test:x`.
  const takesTasks = tool !== 'rails' || task.includes(':') || !RAILS_OWN.test(task)
  if (takesTasks && rest.some((arg, index) => !NAMED.test(`${tool} ${rest[index - 1]}`) && isGraveFurther(arg)))
    return null
  return named.some((word) => runsAnything(word) || isGrave(word)) ? null : ruleFrom([...start, ...named])
}

/** How cargo is told which program to run. */
const CARGO_PROGRAM = /^(-p|--(bin|package|example))$/
const isPython = (word: string) => /^python3?$/.test(word)
/** Whether Python is to find a module, for which it looks in the folder first. */
const runsModule = ([tool = '', option]: ReadonlyArray<string>) => /^python/.test(programOf(tool)) && option === '-m'
const isArtisan = (word: string) => programOf(word) === 'artisan'

/** The rule for what pnpm is to run in the packages that `chosen` names. */
const ruleInPackages = (chosen: ReadonlyArray<string>, args: ReadonlyArray<string>) => {
  const [started = ''] = startedBy(['pnpm', ...args])
  // It runs in the folder of the package, where a path is another file and git may be in another repository.
  if (/^(exec|x|dlx)$/.test(args[0] ?? '') || isScript(started) || TWO_WORDS.has(programOf(started))) return null
  const end = endOfOptions(args)
  const isHanded = args[0] === 'run' || ONE_WORD.has(started)
  if (!isHanded && args.slice(0, end === -1 ? undefined : end).some((arg) => MORE_PACKAGES.test(arg))) return null
  const inside = ruleOf(['pnpm', ...args])
  return inside && ['pnpm', ...chosen, ...inside.split(' ').slice(1)].join(' ')
}

/** What an environment is chosen with. Many tools accept the start of it too. */
const ENVIRONMENT = ['target', 'environment', 'database', 'stage']
const PRODUCTION = /^(prod|production|live)$/i
const namesProduction = (name: string) => name.split(BETWEEN).some((part) => PRODUCTION.test(part))
/** Where installed programs are, which aren't the project's own. */
const INSTALLED = /(^|\/)(node_modules\/\.|\.?venv\/|vendor\/)bin\//
/** Whether a rule is for something that the project itself defines, where a plain word can be an environment. */
const isOwn = (rule: ReadonlyArray<string>) => {
  if (/^(cargo r(un)?|dotnet run)( |$)/.test(rule.join(' '))) return true
  if (rule.some((word) => TASKS.has(programOf(word)) && OWN_TASKS.test(programOf(word)))) return true
  if (rule.some((word) => ONE_WORD.has(programOf(word)) || (isScript(word) && INSTALLED.test(word)))) return false
  if (rule.some((word) => (isScript(word) || isScriptFile(word)) && !/^@|(^|\/)(bundle|composer|rails)$/.test(word)))
    return true
  return isScriptOrProgram(rule[1] === 'workspace' ? ['yarn', ...rule.slice(3)] : rule)
}
/** Whether an option, a variable (`env=prod`) or a plain word chooses production. Some tools have a letter for it. */
const reachesProduction = (words: ReadonlyArray<string>) => {
  // There it is a branch or a file, and `--stage` something else.
  if (words[0] === 'git') return false
  const known = ruleOf(words)?.split(' ') ?? []
  const last = known.at(-1) ?? ''
  const rest = words.slice(words.indexOf(last, known.length - 1) + 1)
  // What goes to the script or program comes after npm's or cargo's own options.
  const given = words[0] === 'npm' ? withoutWorkspaces(rest) : rest
  const own = /^(npm|cargo)$/.test(words[0] ?? '') ? given.findIndex((arg) => arg === '--' || !arg.startsWith('-')) : 0
  const [next = '', afterNext = ''] = own === -1 ? [] : given.slice(own)
  if (known.length > 0 && PRODUCTION.test(next === '--' ? afterNext : next) && isOwn(known)) return true
  const isDbt = words.some((word) => programOf(word) === 'dbt')
  const isMaven = words.some((word) => /^mvnw?$/.test(programOf(word)))
  // To tools that do one thing it is a pattern, and `go list` takes nothing after it.
  const hasLetter = known.length > 0 && !ONE_WORD.has(programOf(last)) && known.join(' ') !== 'go list'
  return words.some((word, index) => {
    const [, profile] = (isMaven && /^(?:-P|--activate-profiles=?)(.*)$/.exec(word)) || []
    // After `!` or `-` a profile is switched off.
    const profiles = profile === undefined ? [] : (profile || (words[index + 1] ?? '')).split(',')
    if (profiles.some((one) => !/^[!-]/.test(one) && namesProduction(one))) return true
    const [, letter] = (hasLetter && /^-e(.*)$/.exec(word)) || []
    // Without a `=` it can be another option, such as `-enable-live-reload`.
    if (letter && PRODUCTION.test(letter)) return true
    const value = letter === '' ? (words[index + 1] ?? '') : letter?.startsWith('=') ? letter : ''
    if (!value.startsWith('-') && namesProduction(value)) return true
    const [, name = '', given] = /^(?:-[PD]|--project-prop=|--?|(?=\w+=))([a-z]{2,})(?:=(.*))?$/.exec(word) ?? []
    const [, attached] = (isDbt && /^-[a-su-z]*t=?(.*)$/.exec(word)) || []
    const isChosen = attached !== undefined || (name !== '' && ENVIRONMENT.some((option) => option.startsWith(name)))
    return isChosen && namesProduction(given ?? (attached || (words[index + 1] ?? '')))
  })
}
/** Where production is only a way to build or to test. */
const BUILDS = /^(build|bundle|test|tst|t|e2e|lint)(?![a-z])/i
const MAVEN_BUILDS = /^(package|verify|compile)$/
/** Options of Maven with a value after them, not one more task. */
const MAVEN_VALUE = /^(-[PTfs]|--(threads|file|settings))$/
/** Those whose tasks work on a database, whatever they are called. */
const ON_DATABASE = /^(dbt|artisan)$/
const isBuild = (rule: string, words: ReadonlyArray<string>) => {
  const known = rule.split(' ').map(programOf)
  if (known.some((word) => ON_DATABASE.test(word))) return false
  // Each argument of these is one more task. After `--` Turbo has what goes to the tasks.
  const tool = words.map(programOf).find((word) => word === 'turbo' || OWN_TASKS.test(word))
  const end = tool === 'turbo' ? endOfOptions(words) : -1
  const more = tool ? words.slice(known.length, end === -1 ? undefined : end) : []
  const isMaven = /^mvnw?$/.test(tool ?? '')
  const builds = (word: string) => BUILDS.test(word) || (isMaven && MAVEN_BUILDS.test(word))
  const isValue = (option = '') => NAMED.test(`${tool} ${option}`) || (isMaven && MAVEN_VALUE.test(option))
  return (
    (known.includes('webpack') || builds(known.at(-1) ?? '')) &&
    more.every((word, index) => /^-|=/.test(word) || builds(word) || isValue(more[index - 1]))
  )
}
/** What tools of one word do besides that: they install, or run a package from elsewhere. */
const BESIDES: ReadonlyMap<string, RegExp> = new Map([
  ['eslint', /^--(init|inspect-config|mcp)$/],
  ['vitest', /^init$/],
  ['biome', /^upgrade$/],
  ['golangci-lint', /^custom$/],
  ['xcodebuild', /^-(download|import|runFirstLaunch|license)/],
])
/** Whether Playwright is to do more than test: it also installs, records and serves. By itself it only shows its help. */
const isBesidesTests = (args: ReadonlyArray<string>) => {
  const command = args.find((word) => !word.startsWith('-')) ?? 'test'
  // For a script of that name. Only at the start: after an option it can be that one's value, with a command to come.
  const isFile = /[./]/.test(command) && command === args.find((word) => word !== '--')
  return !isFile && !/^(test|show-report|merge-reports)$/.test(command)
}
const isBesides = (tool: string, args: ReadonlyArray<string>) => {
  const program = programOf(tool)
  return program === 'playwright' ? isBesidesTests(args) : args.some((arg) => BESIDES.get(program)?.test(arg))
}
/** The rule for a command, or null when it can't have one. */
const ruleFor = (words: ReadonlyArray<string>) => {
  const rule = ruleOf(words)
  if (rule === null) return null
  const known = rule.split(' ')
  if (isBesides(known.at(-1) ?? '', words.slice(known.length))) return null
  return reachesProduction(words) && !isBuild(rule, words) ? null : rule
}

/** The first words of a command that say what it does, or null when saying yes to those would say yes to anything. */
const ruleOf = ([tool = '', ...args]: ReadonlyArray<string>): string | null => {
  const [second = '', third = ''] = args
  const rule = (...words: ReadonlyArray<string>) => ruleFrom(words)
  if (/^\w+\+?=/.test(tool) || isRisky(tool, args)) return null
  for (const count of [3, 5]) {
    const start = [tool, ...args].slice(0, count)
    if (start.every((word) => !word.includes(' ')) && PYTHON_MODULE.test(start.join(' '))) return start.join(' ')
  }
  if (/^(uv|poetry)$/.test(tool) && second === 'run' && isPython(third)) {
    const inside = ruleOf(args.slice(1))
    return inside && `${tool} ${second} ${inside}`
  }
  // With that it no longer asks before it changes production.
  if (isArtisan(tool) && /^(migrate|db:seed)/.test(second) && args.some((arg) => arg.startsWith('--f'))) return null
  if (isArtisan(tool))
    return isTask(second) && !isGraveTask(second) && !ARTISAN.test(second) ? rule(tool, second) : null
  if (tool === 'php' && isArtisan(second)) {
    const inside = ruleOf(args)
    return inside && rule(tool, ...inside.split(' '))
  }
  if (tool === 'terraform') return /^(validate|fmt)$/.test(second) ? rule(tool, second) : null
  if (tool === 'cargo' && /^r(un)?$/.test(second)) {
    // The code that `cargo test` runs too, but with tasks of its own.
    if (args.some((arg) => arg !== '--release' && isGraveTask(arg))) return null
    const end = args.indexOf('--')
    const [option = '', name = '', ...more] = end === -1 ? args.slice(1) : args.slice(1, end)
    if ([option, name, ...more].every((arg) => arg === '' || arg.startsWith('-'))) return rule(tool, second)
    // A second one could be of another package.
    const isNamed =
      CARGO_PROGRAM.test(option) && PACKAGE.test(name) && (!GRAVE.test(name) || NAMES_PART.test(`${option} ${name}`))
    return isNamed && more.every((arg) => /^-(?!p|-(bin|package|example)\b)/.test(arg))
      ? [tool, second, option, name].join(' ')
      : null
  }
  if (isScript(tool)) {
    const program = programOf(tool)
    if (runsAnything(tool) || isGrave(basename(tool))) return null
    if (OWN_TASKS.test(program)) return ruleWithOwnTask([tool], args)
    if (TASKS.has(program) || ONE_WORD.has(program)) return rule(tool)
    if (!TWO_WORDS.has(program)) return ruleWithTask([tool], args)
    if (args.length === 0) return INSTALLS_BARE.test(tool) ? null : rule(tool)
    const inside = ruleOf([program, ...args])
    return inside && rule(tool, ...inside.split(' ').slice(1))
  }
  if (tool === 'git') return GIT.has(second) ? rule(tool, second) : null
  if (tool === 'gh') return GH.has(third) ? rule(tool, second, third) : null
  if (tool === 'docker' && !DOCKER_SAFE.test(second) && !DOCKER_SAFE.test(`${second} ${third}`)) return null
  if (tool === 'bundle' && !BUNDLE.has(second)) return null
  if (tool === 'npm' && (!NPM.has(second) || (second === 'audit' && args.includes('fix')))) return null
  if (tool === 'composer' && COMPOSER.some((name) => name.startsWith(second))) return null
  if (tool === 'pnpm' && second === 'audit' && args.includes('--fix')) return null
  const packages = tool === 'pnpm' ? packagesIn(args) : 0
  if (packages > 0) return ruleInPackages(args.slice(0, packages), args.slice(packages))
  if (tool === 'pnpm' && PNPM_TEST.test(second)) {
    const end = endOfOptions(args)
    const options = end === -1 ? args : args.slice(0, end)
    if (options.some((arg) => MORE_PACKAGES.test(arg) || ALL_PACKAGES.test(arg))) return null
  }
  const whole = [tool, ...args].join(' ')
  if (GRAVE_COMMAND.test(whole) || DENO_LOOSE.test(whole) || startsGrave([tool, ...args])) return null
  if (tool === 'yarn' && /^workspaces?$/.test(second)) {
    const where = second === 'workspace' ? 2 : 1
    const inside = ruleOf([tool, ...args.slice(where)])
    return inside && rule(tool, ...args.slice(0, where), ...inside.split(' ').slice(1))
  }
  const takesAnother =
    WRAPPERS.has(second) || (tool === 'docker' && DOCKER.has(second)) || (tool === 'deno' && second === 'task')
  const isUnknown = (program: string) => !ONE_WORD.has(programOf(program)) && !TWO_WORDS.has(programOf(program))
  const line = `${[tool, ...args].join(' ')} `
  if (OWN_TASKS.test(tool) && args.some((arg) => !arg.startsWith('-'))) return ruleWithOwnTask([tool], args)
  const started = takesAnother ? 2 : 1
  if (RUNS_PROGRAM.test(line) && OWN_TASKS.test(programOf(args[started - 1] ?? '')))
    return ruleWithOwnTask([tool, ...args.slice(0, started)], args.slice(started))
  if (TWO_WORDS.has(tool) && takesAnother) {
    if (third === '' || runsAnything(third) || isGrave(third)) return null
    const isProgram = RUNS_PROGRAM.test(line) || (INTERPRETERS.has(tool) && isScript(third))
    return RUNS_OWN.test(line) || (isProgram && isUnknown(third))
      ? ruleWithTask([tool, second, third], args.slice(2))
      : rule(tool, second, third)
  }
  if ((INTERPRETERS.has(tool) && isScript(second)) || (isPython(tool) && /^[^/]+\.py$/.test(second)))
    return isGrave(basename(second)) ? null : ruleWithTask([tool, second], args.slice(1))
  if (TWO_WORDS.has(tool)) {
    if (second === '' || runsAnything(second) || isGrave(second)) return null
    const hasTasks = (RUNS_PROGRAM.test(line) && isUnknown(second)) || HAS_TASKS.test(line)
    return hasTasks ? ruleWithTask([tool, second], args.slice(1)) : rule(tool, second)
  }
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
  // Its config can run programs, and a folder that came with a commit can have one.
  const runs = parts.flatMap(({ words }) => [words, startedBy(words)])
  if (at === null && runs.some(([tool = '']) => programOf(tool) === 'git')) return null
  const cds = parts.filter(({ words: [tool] }) => tool === 'cd').slice(1)
  // Where that goes depends on the one before.
  if (cds.some(({ words: [, to = ''] }) => !isAbsolute(to))) return null
  // In another folder the same path is another script.
  const moves =
    at !== folder || parts.some(({ words: [tool, to = ''] }) => tool === 'cd' && resolve(folder, to) !== folder)
  if (
    moves &&
    // `@org/tool` is a package.
    runs.some(
      ([tool = '', second = '']) =>
        ((isScript(tool) || isScriptFile(tool)) && !tool.startsWith('@')) ||
        (INTERPRETERS.has(tool) && (isScript(second) || isScriptFile(second) || isArtisan(second))) ||
        runsModule([tool, second]),
    )
  )
    return null
  // Made anew, so that a rule from before some check was added doesn't get around it.
  const rules = parts
    .filter((part) => !isHarmless(part, folder))
    .map(({ words }) => {
      const rule = ruleFor(words)
      if (rule === null || REACH.has(words[0] ?? '')) return rule
      const known = rule.split(' ')
      const args = words.slice(known.length)
      return words.some((arg) => leaves(arg, folder)) || isLoose(known.at(-1) ?? '', args) ? null : rule
    })
  return rules.every((rule) => rule !== null) ? [...new Set(rules)].filter((rule) => !allowed.includes(rule)) : null
}

/** Whether a rule from before still counts: one that would not be offered any more never does. */
export const isStillRule = (rule: string, folder: string) => missingRules(rule, [], folder)?.join() === rule

/** Groups of commands of tools that aren't known here. */
const GROUP =
  /^(php artisan|(aws|az|gcloud|supabase)( \S+)?|kubectl|helm|terraform|pulumi|brew|pip|pipx|gem|apt|apt-get|systemctl|podman|docker-compose|heroku|vercel|netlify|wrangler|firebase|(kubectl|podman|docker-compose) (exec|run))$/
/** What runs any command or code besides `RUNS_ANYTHING`, or ends the programs of others. */
const FINAL = new Set(
  '. source exec builtin noglob coproc watch timeout gtimeout nice stdbuf setsid caffeinate parallel script expect osascript doas su find awk gawk java lua Rscript xcrun tmux screen psql mysql sqlite3 mongosh kill pkill killall dd shred rmdir unlink trash crontab launchctl diskutil security'.split(
    ' ',
  ),
)
/** A program that has tasks of its own, or may have them, without one. */
const isTaskless = ([tool = '', second = '', ...more]: ReadonlyArray<string>) => {
  const line = `${tool} ${second} `
  return more.length === 0 && !ONE_WORD.has(second) && (RUNS_PROGRAM.test(line) || HAS_TASKS.test(line))
}

/**
 * Whether a pattern of Claude's for commands covers more than one that can't be taken back, reaches others or installs.
 * Only what is before its first star is known. A pattern without one is a single command.
 */
export const isFinal = (pattern: string) => {
  const [, start] = /^([\s\S]*?)[ :]?(?<!\\)\*/.exec(pattern) ?? []
  if (start === undefined) return false
  // Of several commands only the first would be judged below.
  if (/[;&|\n`(){}<>]/.test(start.replace(/'[^']*'|"[^"$`]*"/g, ''))) return true
  const [named = '', ...rest] = start.replace(/^(\w+=\S*(\s+|$))+/, '').split(/\s+/)
  // `python3.13` is one of Python's names, and quotes or a backslash hide which it is.
  const tool = programOf(named).replace(/^(python|ruby|perl|php|lua|pip)[\d.]+$/, '$1')
  const [second = '', third = ''] = rest
  const words = [tool, ...rest]
  if (tool === '' || /['"\\]/.test(named) || FINAL.has(tool)) return true
  if (tool === 'git') return !GIT.has(second)
  if (tool === 'gh') return !GH.has(third)
  // It would cover `install` too.
  if (programOf(words.at(-1) ?? '') === 'playwright' || isBesides(tool, rest)) return true
  // Claude often names only what starts it, as in `npm run *`.
  if (TWO_WORDS.has(tool)) return ruleFor(words) === null || isTaskless(words)
  if (RUNS_ANYTHING.has(tool) || GROUP.test(words.join(' ')) || reachesProduction([named, ...rest])) return true
  return words.some((word) => !WRAPPERS.has(word) && (GRAVE.test(word) || isGraveTask(word)))
}
