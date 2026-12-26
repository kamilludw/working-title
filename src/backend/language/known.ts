import { constants } from 'node:fs'
import { access, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, extname, join } from 'node:path'
import { Effect } from 'effect'
import { Exec } from '../Exec.ts'
import { LoginEnv } from '../LoginEnv.ts'

/** By extension, the name that the protocol has for a language. */
const LANGUAGES: Readonly<Record<string, string>> = {
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'typescriptreact',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'javascriptreact',
  '.json': 'json',
  '.jsonc': 'jsonc',
  '.css': 'css',
  '.py': 'python',
  '.pyi': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.tf': 'terraform',
  '.tfvars': 'terraform-vars',
  '.kt': 'kotlin',
  '.kts': 'kotlin',
}
/** Those whose server is seldom a project's own, with a file name that has it. */
const INSTALLED: Readonly<Record<string, string>> = {
  Python: 'a.py',
  Go: 'a.go',
  Rust: 'a.rs',
  Terraform: 'a.tf',
  Kotlin: 'a.kt',
}
/** The extensions of those that have names to find. */
export const CODE = Object.entries(LANGUAGES).flatMap(([extension, language]) =>
  ['json', 'jsonc', 'css', 'terraform-vars'].includes(language) ? [] : [extension],
)
export const languageOf = (path: string) => LANGUAGES[extname(path).toLowerCase()] ?? null

interface Candidate {
  readonly name: string
  readonly command: string
  readonly args: ReadonlyArray<string>
  /** What `--version` has to print for it to be a language server at all. */
  readonly version?: RegExp
  /** Only the project's own: elsewhere its rules would mean nothing. */
  readonly projectOnly?: boolean
  /** It only knows the packages of files that are open, and doesn't say so. */
  readonly partial?: boolean
  /** It formats in a style that no project chose. */
  readonly ownStyle?: boolean
  /** Whether a project wants its files as this program, `file`, formats them. Without it, always. */
  readonly isChosen?: (root: string, path: string, file: string) => Promise<boolean>
  readonly env?: Readonly<Record<string, string>>
  readonly options?: unknown
  /** Its settings, by section. */
  readonly settings?: Readonly<Record<string, unknown>>
}

// Otherwise they fetch types for JavaScript projects from npm.
const NO_DOWNLOADS = { disableAutomaticTypeAcquisition: true }
const JAVASCRIPT = ['typescript', 'typescriptreact', 'javascript', 'javascriptreact']

/** The top of the repo that a folder is in, or else the folder itself. */
const topOf = async (folder: string) => {
  for (let at = folder; ; at = dirname(at)) {
    if (await stat(join(at, '.git')).catch(() => null)) return at
    if (at === dirname(at)) return folder
  }
}

/**
 * Whether the nearest settings in the repo are Ruff's, or without any the project has a Ruff of its own. Many use it only
 * to lint, and format with Black.
 */
const choseRuff = async (root: string, path: string, file: string) => {
  const textIn = (folder: string, name: string) => readFile(join(folder, name), 'utf8').catch(() => null)
  const top = await topOf(root)
  for (let at = dirname(join(root, path)); at.length >= top.length; at = dirname(at)) {
    const own = (await textIn(at, '.ruff.toml')) ?? (await textIn(at, 'ruff.toml'))
    const shared = (await textIn(at, 'pyproject.toml')) ?? ''
    if (/^\[tool\.black\]/m.test(shared))
      return own === null ? /^\[tool\.ruff\.format[\].]/m.test(shared) : /^\[format[\].]/m.test(own)
    if (own !== null || /^\[tool\.ruff[\].]/m.test(shared)) return true
    if (at === top) break
  }
  return file.startsWith(`${root}/`)
}

/**
 * The servers this app knows. A file gets the first candidate that is there from every row for its language. When
 * several can do something of which only one is needed, such as formatting, the last row does it.
 */
const KNOWN: ReadonlyArray<{
  readonly languages: ReadonlyArray<string>
  readonly candidates: ReadonlyArray<Candidate>
}> = [
  {
    languages: JAVASCRIPT,
    candidates: [
      {
        name: 'TypeScript',
        command: 'tsc',
        args: ['--lsp', '--stdio'],
        version: /^Version ([7-9]|\d\d)\./,
        partial: true,
        ownStyle: true,
        settings: { typescript: NO_DOWNLOADS, javascript: NO_DOWNLOADS, 'js/ts': NO_DOWNLOADS },
      },
      {
        name: 'TypeScript',
        command: 'typescript-language-server',
        args: ['--stdio'],
        partial: true,
        ownStyle: true,
        options: { disableAutomaticTypingAcquisition: true },
      },
    ],
  },
  {
    languages: [...JAVASCRIPT, 'json', 'jsonc', 'css'],
    candidates: [{ name: 'Biome', command: 'biome', args: ['lsp-proxy'], projectOnly: true }],
  },
  {
    languages: ['python'],
    candidates: [
      { name: 'basedpyright', command: 'basedpyright-langserver', args: ['--stdio'] },
      { name: 'Pyright', command: 'pyright-langserver', args: ['--stdio'] },
    ],
  },
  {
    languages: ['python'],
    candidates: [{ name: 'Ruff', command: 'ruff', args: ['server'], isChosen: choseRuff }],
  },
  { languages: ['go'], candidates: [{ name: 'gopls', command: 'gopls', args: [] }] },
  {
    languages: ['rust'],
    candidates: [
      {
        name: 'rust-analyzer',
        command: 'rust-analyzer',
        args: [],
        // Rustup has one that only says it isn't installed.
        version: /^rust-analyzer /,
        // Or it would install the toolchain that a project asks for.
        env: { RUSTUP_AUTO_INSTALL: '0' },
      },
    ],
  },
  {
    languages: ['terraform', 'terraform-vars'],
    candidates: [{ name: 'terraform-ls', command: 'terraform-ls', args: ['serve'] }],
  },
  { languages: ['kotlin'], candidates: [{ name: 'Kotlin', command: 'kotlin-lsp', args: ['--stdio'] }] },
]

/** The first program for a file, which says whose names go together: TypeScript's and JavaScript's do. */
export const familyOf = (path: string) =>
  KNOWN.find(({ languages }) => languages.includes(languageOf(path) ?? ''))?.candidates[0]?.command

export interface FoundServer extends Candidate {
  /** Absolute. */
  readonly file: string
}

/** Where a project's own tools can be for a file, nearest first. */
export const toolFolders = (root: string, path: string) => {
  const bins = ['node_modules/.bin', ...(languageOf(path) === 'python' ? ['.venv/bin', 'venv/bin'] : [])]
  const folders: Array<string> = []
  for (let at = dirname(join(root, path)); at.length >= root.length; at = dirname(at)) {
    folders.push(...bins.map((bin) => join(at, bin)))
    if (at === root) break
  }
  return folders
}

export const isExecutable = (file: string) =>
  access(file, constants.X_OK)
    .then(() => stat(file))
    .then(
      (info) => info.isFile(),
      () => false,
    )

/** The servers for a file, of the project or else of the user. */
export const findServers = Effect.fn('language.find')(function* (
  root: string,
  path: string,
  isRunning: (program: string) => boolean,
  own: ReadonlyArray<string> = toolFolders(root, path),
) {
  const exec = yield* Exec
  const env = yield* yield* LoginEnv
  const folders = [...own, ...(env.PATH ?? '').split(delimiter).filter((folder) => folder.startsWith('/'))]
  const fits = Effect.fnUntraced(function* (candidate: Candidate, file: string) {
    if (!(yield* Effect.promise(() => isExecutable(file)))) return false
    // Asking takes a moment, for every file that is shown.
    if (!candidate.version || isRunning(file)) return true
    const { env, version } = candidate
    return yield* exec.run(file, ['--version'], { cwd: root, timeout: 10_000, ...(env && { env }) }).pipe(
      Effect.map(({ stdout }) => version.test(stdout)),
      Effect.orElseSucceed(() => false),
    )
  })
  const language = languageOf(path)
  const found: Array<FoundServer> = []
  for (const { candidates, languages } of KNOWN) {
    if (language === null || !languages.includes(language)) continue
    const places = folders.flatMap((folder) =>
      candidates
        .filter(({ projectOnly }) => !projectOnly || own.includes(folder))
        .map((candidate) => ({ candidate, file: join(folder, candidate.command) })),
    )
    for (const { candidate, file } of places) {
      if (!(yield* fits(candidate, file))) continue
      found.push({ ...candidate, file })
      break
    }
  }
  return found
})

/** What the user has installed for each language, and what the app looks for. */
export const installedServers = Effect.fn('language.installed')(function* () {
  return yield* Effect.forEach(
    Object.entries(INSTALLED),
    ([name, file]) =>
      Effect.map(
        findServers(homedir(), file, () => false, []),
        (found) => ({
          name,
          server: found[0]?.name ?? null,
          wanted:
            KNOWN.find(({ languages }) => languages.includes(languageOf(file) ?? ''))?.candidates[0]?.command ?? '',
        }),
      ),
    { concurrency: 'unbounded' },
  )
})
