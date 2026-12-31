import { access, readFile } from 'node:fs/promises'
import { basename, dirname, join, relative } from 'node:path'
import { Effect } from 'effect'
import { Rejected } from '../../shared/rejected.ts'
import type { TestName, TestRun } from '../../shared/rpc/terminal.ts'
import { Exec } from '../Exec.ts'
import { isInside, toRead } from '../files/paths.ts'
import type { Env } from '../LoginEnv.ts'
import { topOf } from '../worktrees/head.ts'

/** What to start, and where. Arguments go to the program as they are: no shell reads them. */
interface Line {
  readonly file: string
  readonly args: Array<string>
  readonly cwd: string
  readonly env?: Env
}
type Runner = 'vitest' | 'jest' | 'playwright' | 'node'

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  )
const textOf = (path: string) => readFile(path, 'utf8').catch(() => null)

/** The folders from that of `path` up to the root, which is `''`. */
export const foldersUp = (path: string): ReadonlyArray<string> => {
  const folders = path.split('/').slice(0, -1)
  return [...folders.map((_, index) => folders.slice(0, folders.length - index).join('/')), '']
}
const firstOf = async <A>(folders: ReadonlyArray<string>, find: (folder: string) => Promise<A | null>) => {
  for (const folder of folders) {
    const found = await find(folder)
    if (found !== null) return found
  }
  return null
}
const firstWith = (root: string, folders: ReadonlyArray<string>, names: ReadonlyArray<string>, is = exists) =>
  firstOf(folders, async (folder) => {
    for (const name of names) if (await is(join(root, folder, name))) return { folder, name }
    return null
  })

const escaped = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')
/** A regular expression for a name. */
const patternOf = (name: TestName) => name.map(escaped).join('.*')

/** What a runner calls a test is all its names, one after the other. */
export const nameFilter = (runner: Runner, names: ReadonlyArray<TestName>, isGroup: boolean) => {
  // Vitest puts `>` between them since version 5.
  const between = runner === 'vitest' ? '( > | )' : ' '
  const name = names
    .map((name, index) => {
      if (name.length === 0) return `(.*${between})?`
      return patternOf(name) + (index === names.length - 1 ? '' : between)
    })
    .join('')
  // Playwright has the project and the file in front of it, and tags after it.
  if (runner === 'playwright') return `(^| )${name}${isGroup ? '( |$)' : '( @|$)'}`
  return `^ ?${name}${isGroup ? '( |$)' : '$'}`
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: that is what colours are made of.
const CONTROLS = /\x1b\[[\d;?]*[A-Za-z]/g
const PASSED = {
  /** Its own summary, then that of pytest-sugar, which has a line for each count. */
  python: /\b[1-9]\d* (?:passed|xfailed|xpassed)\b.* in \d|^[ \t]*[1-9]\d* (?:passed|xfailed|xpassed)\b/m,
  /** Not always at the start of a line: what the test printed may come first. */
  go: /--- PASS: \S+ \(/,
  /** Vitest and Jest, then Playwright. */
  script: /^[ \t]*(?:Tests:?[ \t].*\b[1-9]\d* (?:passed|expected fail)|[1-9]\d* (?:passed|flaky))\b/m,
}
/** Whether a run says that a test of the file passed. All runners also end well when none was run. */
export const sawPass = (path: string, output: string) => {
  const text = output.replace(CONTROLS, '')
  if (path.endsWith('.py')) return PASSED.python.test(text)
  if (path.endsWith('.go')) return PASSED.go.test(text)
  if (PASSED.script.test(text)) return true
  // Where no test ran, Node counts the file as one that passed.
  const itself = new RegExp(`^✔ (.*/)?${escaped(basename(path))} \\(`, 'm').test(text) ? 1 : 0
  return Number(/^ℹ pass (\d+)/m.exec(text)?.[1] ?? 0) > itself
}

/** Whose tests a text has, by what it imports. */
export const importedRunner = (text: string): Runner | null => {
  const names = [...text.matchAll(/(?:\bfrom|\bimport|\brequire\()\s*['"]([^'"\n]+)['"]/g)].map(([, name = '']) => name)
  if (names.some((name) => /(^|\/)vitest$/.test(name))) return 'vitest'
  if (names.some((name) => name === '@playwright/test' || name === 'playwright/test')) return 'playwright'
  if (names.includes('@jest/globals')) return 'jest'
  return names.includes('node:test') ? 'node' : null
}
/** Fixtures are often in a file of their own, which the tests import instead of the runner. */
const runnerNearby = async (file: string, text: string) => {
  const nearby = [...text.matchAll(/\bfrom\s*['"](\.[^'"\n]+)['"]/g)].slice(0, 20)
  for (const [, name = ''] of nearby)
    for (const ending of ['', '.ts', '.js', '.tsx', '/index.ts', '/index.js']) {
      const other = await textOf(join(dirname(file), name + ending))
      const runner = other === null ? null : importedRunner(other)
      if (runner) return runner
    }
  return null
}

const DEPENDENCIES = { vitest: 'vitest', jest: 'jest', playwright: '@playwright/test' }
const KNOWN = Object.entries(DEPENDENCIES) as ReadonlyArray<[keyof typeof DEPENDENCIES, string]>
interface Package {
  readonly folder: string
  readonly runners: ReadonlyArray<Runner>
  readonly hasTsx: boolean
}
/** Null where there is no package. */
const packageIn = async (root: string, folder: string): Promise<Package | null> => {
  const text = await textOf(join(root, folder, 'package.json'))
  if (text === null) return null
  try {
    const { dependencies, devDependencies, scripts } = JSON.parse(text)
    const installed = { ...dependencies, ...devDependencies }
    const uses = Object.values(scripts ?? {}).some((script) => /\b(?:node|tsx)\b.*\s--test\b/.test(String(script)))
    return {
      folder,
      runners: [
        ...KNOWN.filter(([, name]) => name in installed).map(([runner]) => runner),
        ...(uses ? ['node' as const] : []),
      ],
      hasTsx: 'tsx' in installed,
    }
  } catch {
    return { folder, runners: [], hasTsx: false }
  }
}

const configsOf = (tool: string) =>
  ['ts', 'js', 'mts', 'mjs', 'cjs', 'cts', 'json'].map((ending) => `${tool}.config.${ending}`)
/**
 * Whether a configuration of Vite is one of Vitest too. Most are for the build only, where `test` can be what the files
 * of a chunk have to match: a pattern or a function.
 */
const isForTests = async (path: string) => /\btest\s*:\s*(?![\s/'"`(]|\w+\s*=>)/.test((await textOf(path)) ?? '')

const refuse = (message: string) => new Rejected({ message })

/** `project` is its folder in the repo at `root`, where what has no settings of its own starts. */
type LineOf = (root: string, run: TestRun, project: string) => Promise<Line>

const scriptLine: LineOf = async (root, { path, tests }, project) => {
  const file = join(root, path)
  const text = (await textOf(file)) ?? ''
  const folders = foldersUp(path)
  const packages = (await Promise.all(folders.map((folder) => packageIn(root, folder)))).filter((one) => one !== null)
  const runner =
    importedRunner(text) ??
    (await runnerNearby(file, text)) ??
    packages.find(({ runners }) => runners.length > 0)?.runners[0] ??
    null
  if (runner === null) throw refuse('No test runner found: Vitest, Jest, Playwright or node:test.')

  // Where its configuration is: a repo with many packages may only have the runner at the top.
  const own = await firstWith(root, folders, configsOf(runner))
  const config = own ?? (runner === 'vitest' ? await firstWith(root, folders, configsOf('vite'), isForTests) : null)
  const home =
    packages.find(({ folder, runners }) => folder === config?.folder || runners.includes(runner)) ?? packages[0]
  const cwd = join(root, config && !home ? config.folder : (home?.folder ?? project))
  const pattern = tests._tag === 'One' ? nameFilter(runner, tests.names, tests.isGroup) : null

  if (runner === 'node') {
    // Node leaves out types by itself, but nothing else that TypeScript has.
    const loader = /\.[cm]?tsx?$/.test(path) && packages.some(({ hasTsx }) => hasTsx) ? ['--import', 'tsx'] : []
    return {
      file: 'node',
      args: [...loader, '--test', ...(pattern === null ? [] : [`--test-name-pattern=${pattern}`]), file],
      cwd,
    }
  }
  const bin = await firstWith(root, folders, [`node_modules/.bin/${runner}`])
  if (!bin) throw refuse(`${runner} is not installed in this project’s node_modules.`)
  const program = { file: join(root, bin.folder, bin.name), cwd }
  switch (runner) {
    case 'vitest':
      return { ...program, args: ['run', ...(pattern === null ? [] : [`--testNamePattern=${pattern}`]), file] }
    case 'jest':
      return {
        ...program,
        args: [...(pattern === null ? [] : [`--testNamePattern=${pattern}`]), '--runTestsByPath', file],
      }
    case 'playwright':
      return {
        ...program,
        args: ['test', ...(pattern === null ? [] : [`--grep=${pattern}`]), `${escaped(file)}$`],
        // Its report would keep the command from ending.
        env: { PLAYWRIGHT_HTML_OPEN: 'never' },
      }
  }
}

const PYTHON_SETTINGS = ['pyproject.toml', 'pytest.ini', 'tox.ini', 'setup.cfg']
const PYTESTS = ['.venv/bin/pytest', 'venv/bin/pytest', 'uv.lock', 'poetry.lock']
/** Whether a file of settings has some for pytest. */
const isForPytest = async (path: string) => /^\[(tool[.:])?pytest\b/m.test((await textOf(path)) ?? '')

const pythonLine: LineOf = async (root, { path, tests }, project) => {
  const folders = foldersUp(path)
  // Above the project they may be for other tools only. Its tests can count on its own folder then.
  const home = await firstWith(root, folders, PYTHON_SETTINGS, (file) =>
    isInside(join(root, project), file) ? exists(file) : isForPytest(file),
  )
  const cwd = join(root, home?.folder ?? project)
  const names = tests._tag === 'One' ? tests.names.map((name) => name.join('')) : []
  const target = [join(root, path), ...names].join('::')
  // In one search: the lockfile of a package counts for more than an environment further up.
  const own = await firstWith(root, folders, PYTESTS)
  if (own === null) return { file: 'pytest', args: [target], cwd }
  if (own.name.endsWith('.lock')) return { file: own.name.slice(0, -5), args: ['run', 'pytest', target], cwd }
  return { file: join(root, own.folder, own.name), args: [target], cwd }
}

/** Tags that Go sets by itself, or that nobody builds with. Set by hand, one of a system would take in its files. */
const GO_TAGS = new Set(
  'aix android darwin dragonfly freebsd illumos ios js linux netbsd openbsd plan9 solaris wasip1 windows unix 386 amd64 arm arm64 loong64 mips mips64 mips64le mipsle ppc64 ppc64le riscv64 s390x wasm cgo gc gccgo race msan asan ignore'.split(
    ' ',
  ),
)
/** Those that a file needs to be built at all. None when it has a choice, or may not have one. */
const goTags = (text: string) => {
  const [head = ''] = text.split(/^package\s/m)
  const words =
    /^\/\/go:build (.*)$/m
      .exec(head)?.[1]
      ?.trim()
      .split(/\s*&&\s*/) ?? []
  // One with a dot is a version of Go or an experiment.
  return words.every((word) => /^[\w.]+$/.test(word))
    ? words.filter((word) => !GO_TAGS.has(word) && !word.includes('.'))
    : []
}
/** Those that run by themselves. The window tells them where it has the file open. */
const goTests = (text: string) =>
  [...text.matchAll(/^func ((?:Test|Fuzz|Example)(?![a-z])[\p{L}\p{N}_]*)\(/gmu)].flatMap(([, name = '']) =>
    name === 'TestMain' ? [] : [[name]],
  )
const goLine: LineOf = async (root, { path, tests }, project) => {
  const module = await firstWith(root, foldersUp(path), ['go.mod'])
  const cwd = join(root, module?.folder ?? project)
  // Go runs packages, not files.
  const folder = relative(cwd, dirname(join(root, path)))
  const text = (await textOf(join(root, path))) ?? ''
  const found = tests.names.length > 0 ? tests.names : goTests(text)
  if (found.length === 0) throw refuse('No tests found in this file.')
  const names = found.map(patternOf).join('|')
  const tags = goTags(text)
  return {
    file: 'go',
    args: [
      ...['test', '-v', ...(tags.length === 0 ? [] : [`-tags=${tags.join(',')}`])],
      ...[`-run=^(${names})$`, folder === '' ? '.' : `./${folder}`],
    ],
    cwd,
  }
}

/** Adds the build tags of the user's own Go settings to those of a file, which would replace them. */
export const withOwnTags = Effect.fnUntraced(function* (line: Line, env: Env) {
  const at = line.args.findIndex((arg) => arg.startsWith('-tags='))
  if (line.file !== 'go' || at === -1) return line
  const { run } = yield* Exec
  const flags = yield* run('go', ['env', 'GOFLAGS'], { cwd: line.cwd, env }).pipe(
    Effect.map(({ stdout }) => stdout),
    // Then the test itself says what is wrong.
    Effect.orElseSucceed(() => ''),
  )
  // In quotes they may have spaces between them. The last one counts.
  const own = [...flags.matchAll(/(?<!\S)(['"]?)--?tags=(.*?)\1(?!\S)/g)].at(-1)?.[2] ?? ''
  const tags = `${line.args[at]?.slice('-tags='.length)},${own}`.split(/[\s,]+/).filter((tag) => tag !== '')
  return { ...line, args: line.args.with(at, `-tags=${[...new Set(tags)].join(',')}`) }
})

/** What to start for some tests of a file: the runner that the file's own package has, or the repo further up. */
export const testLine = (root: string, run: TestRun) =>
  Effect.tryPromise({
    try: async () => {
      // Refuses what is outside the folder.
      await toRead(root, run.path)
      const top = await topOf(root)
      const project = relative(top, root)
      const inRepo = { ...run, path: join(project, run.path) }
      if (/\.[cm]?[jt]sx?$/.test(run.path)) return scriptLine(top, inRepo, project)
      if (run.path.endsWith('.py')) return pythonLine(top, inRepo, project)
      if (run.path.endsWith('_test.go')) return goLine(top, inRepo, project)
      throw refuse(`${run.path} has no tests that can be run.`)
    },
    catch: (error) =>
      error instanceof Rejected
        ? error
        : refuse(
            (error as NodeJS.ErrnoException).code === 'ENOENT' ? `${run.path} is not there any more.` : `${error}`,
          ),
  })

export interface NearbyRunner {
  readonly name: string
  /** Its whole path, or only a name for one that is on the PATH. */
  readonly program: string
}
/**
 * The runners that `testLine` would find for a new test beside `path`, if it can run alone: without a network, a browser
 * or a cache in the home folder, as in a sandbox. So neither Playwright nor what `uv run` or `poetry run` starts.
 */
export const runnersNear = async (root: string, path: string, isThere: (program: string) => Promise<boolean>) => {
  const folders = foldersUp(path)
  const found: Array<NearbyRunner> = []
  const packages = await Promise.all(folders.map((folder) => packageIn(root, folder)))
  const runners = new Set(packages.flatMap((one) => one?.runners ?? []))
  if (runners.has('node')) found.push({ name: 'node:test', program: 'node' })
  for (const [runner, name] of [
    ['vitest', 'Vitest'],
    ['jest', 'Jest'],
  ] as const) {
    const bin = runners.has(runner) && (await firstWith(root, folders, [`node_modules/.bin/${runner}`], isThere))
    if (bin) found.push({ name, program: join(root, bin.folder, bin.name) })
  }
  if (path.endsWith('.py') || (await firstWith(root, folders, PYTHON_SETTINGS))) {
    const own = await firstWith(root, folders, PYTESTS, (file) => (file.endsWith('.lock') ? exists : isThere)(file))
    if (!own?.name.endsWith('.lock'))
      found.push({ name: 'pytest', program: own ? join(root, own.folder, own.name) : 'pytest' })
  }
  if (await firstWith(root, folders, ['go.mod'])) found.push({ name: 'go test', program: 'go' })
  const areThere = await Promise.all(found.map(({ program }) => isThere(program)))
  return found.filter((_, index) => areThere[index])
}
