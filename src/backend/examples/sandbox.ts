import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Effect } from 'effect'
import { legible } from '../../shared/legible.ts'
import { printed } from '../../shared/printed.ts'
import { Exec } from '../Exec.ts'
import { type Env, type EnvChange, isBasic } from '../LoginEnv.ts'

const SECONDS = 20
/** A longer value would be no example. */
const LONGEST = 200

/** What came of a command. `Unfit`: it says nothing that belongs in a table. */
export type Ran =
  | { readonly _tag: 'Printed'; readonly text: string }
  | { readonly _tag: 'Failed'; readonly why: string }
  | { readonly _tag: 'Unfit'; readonly why: string }

/** Where a command runs. */
export interface Side {
  readonly cwd: string
  /** The top of its repo. */
  readonly root: string
  /** Only what is in `but` may be read there: what leads out of the old files would run the new ones. */
  readonly closed: { readonly folder: string; readonly but: ReadonlyArray<string> } | null
}

const cut = (text: string) => (text.length > LONGEST ? `${text.slice(0, LONGEST).toWellFormed()}…` : text)

const within = (folders: ReadonlyArray<string>) => folders.map((path) => `(subpath ${JSON.stringify(path)})`).join(' ')

/**
 * What `sandbox-exec` goes by, of which the last rule that fits counts: no network, no writing outside `scratch`, and no
 * way to have another program do it, such as an app, `launchd` or the clipboard. All paths have to be real ones. macOS's
 * bash keeps the text after `<<` in `sh-thd-…`, whatever `TMPDIR` says, and first looks whether it may write there.
 */
export const sealed = (scratch: string) => `(version 1)
(allow default)
(deny network* appleevent-send lsopen job-creation user-preference-write signal file-write*)
(deny mach-lookup (global-name "com.apple.pasteboard.1") (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc"))
(deny process-exec* (literal "/bin/launchctl") (literal "/usr/bin/shortcuts"))
(allow signal (target same-sandbox))
(allow file-write* ${within([scratch])} (literal "/dev/null") (literal "/dev/tty") (regex #"^/dev/fd/"))
(allow file-write* (regex #"^/private/var/tmp/sh-thd-[0-9]+$"))
(allow file-write-data (literal "/private/var/tmp"))
(allow network* ${within([scratch])})
(allow file-write-xattr (literal ${JSON.stringify(dirname(scratch))}))`

const rulesFor = ({ closed }: Side, scratch: string) => `${sealed(scratch)}
${closed ? `(deny file-read-data process-exec* ${within([closed.folder])})` : ''}
${closed && closed.but.length > 0 ? `(allow file-read-data process-exec* ${within(closed.but)})` : ''}
(deny file-read* (regex #"/\\.env(rc|\\.[^/]*)?$"))`

const linesIn = (text: string) => text.split('\n').flatMap((line) => (/[\p{L}\p{N}]/u.test(line) ? [line.trim()] : []))
/** What Node says of anything thrown: below the mark under its place, and with its own version last. */
const THROWN = /^\s*\^+\s*$([\s\S]*)^Node\.js v\d/m
/** Node says this at length before the reason. */
const UNCAUGHT = /^(UnhandledPromiseRejection: ).* with the reason /

/** The line that says what went wrong, of all that a program prints then. */
const complaintIn = (text: string) => {
  const lines = linesIn(text)
  const named = lines.find((line) => /^(Uncaught )?[\w.]*(Error|Exception)\b.*:/.test(line))
  return named ?? linesIn(THROWN.exec(text)?.[1] ?? '')[0]?.replace(UNCAUGHT, '$1') ?? lines.at(-1)
}

const judged = (text: string): Ran => {
  const unfit = (why: string): Ran => ({ _tag: 'Unfit', why })
  if (text === '') return unfit('prints nothing')
  if (text.includes('\n')) return unfit('prints more than one line')
  if (text.length > LONGEST) return unfit(`prints more than ${LONGEST} characters`)
  if (/^(null|undefined|none|nil|true|false|\[.*\]|\{.*\})$/i.test(text))
    return unfit(`prints only ${text}: let it say in words what that means`)
  return { _tag: 'Printed', text }
}

/** Of the user's variables a command gets no more than an agent's do, so none that may be a key. */
export const envFor = (login: Env, chosen: EnvChange): EnvChange => ({
  ...Object.fromEntries(Object.keys(login).flatMap((name) => (isBasic(name) ? [] : [[name, undefined]]))),
  ...(chosen.PATH !== undefined && { PATH: chosen.PATH }),
  NO_COLOR: '1',
})

/** Runs one in a sandbox, with `scratch` as its own temporary folder, and ends all that it started. */
export const runIn = Effect.fnUntraced(function* (side: Side, command: string, env: EnvChange, scratch: string) {
  const { cwd, root } = side
  yield* Effect.promise(() => mkdir(scratch))
  // Not the user's shell: only so does a failure anywhere show.
  const args = ['-p', rulesFor(side, scratch), '/bin/bash', '-e', '-o', 'pipefail', '-c', command]
  // A price or number has spaces of other kinds in many languages.
  const plain = (text: string) =>
    legible(printed(text).replace(/\p{Zs}/gu, ' '))
      .replaceAll(scratch, '$TMPDIR')
      .replaceAll(`${root}/`, '')
      .replaceAll(root, '.')
      .trim()
  return yield* (yield* Exec)
    .run('/usr/bin/sandbox-exec', args, {
      cwd,
      env: { ...env, TMPDIR: scratch },
      timeout: SECONDS * 1_000,
      leavesNothing: true,
    })
    .pipe(
      Effect.map(({ code, stderr, stdout }) => {
        if (code === 0) return judged(plain(stdout))
        const why = complaintIn(plain(`${stdout}\n${stderr}`)) ?? `ends with ${code}`
        return { _tag: 'Failed', why: cut(why) } satisfies Ran
      }),
      Effect.catch(({ message }) =>
        Effect.succeed({
          _tag: 'Failed',
          why: / took too long/.test(message) ? `takes more than ${SECONDS} seconds` : message,
        } satisfies Ran),
      ),
    )
})

const HOME = '/private/tmp'
/** With the process that it is of. Not in the usual folder: its path is too long for the sockets that some tools make. */
const NAME = /^hearthside-(\d+)-\w{6}$/
const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

/**
 * Tells the processes in a sandbox of `sealed` with this folder, as nobody leaves a sandbox. It asks as `sandbox_check`
 * does: only those may do the first there and not the second. The kernel hides the variables of Apple's own programs.
 */
const FIND = String.raw`
  sub may {
    my ($pid, $what) = @_;
    my $no = "\0" x 40;
    my $asked = pack "P q P Q P x120", $no, $pid, $what, 1, $ARGV[0];
    return syscall(381, my $name = "Sandbox", 2, $asked) == 0 ? unpack("Q", $no) == 0 : undef;
  }
  for (split " ", ${'`'}/bin/ps -axo pid=${'`'}) {
    my $own = may($_, "file-write-data");
    print "$_\n" if defined $own && !$own && may($_, "file-write-xattr");
  }`

const removeFolder = Effect.fnUntraced(function* (folder: string) {
  const find = (yield* Exec).run('/usr/bin/perl', ['-e', FIND, folder], { cwd: '/' }).pipe(
    Effect.map(({ stdout }) => stdout.split('\n').flatMap((pid) => (/^\d+$/.test(pid) ? [Number(pid)] : []))),
    Effect.orElseSucceed(() => []),
  )
  // Again, as one may have started another meanwhile.
  for (let turn = 0, found = yield* find; found.length > 0 && turn < 5; turn++, found = yield* find)
    for (const pid of found) yield* Effect.ignore(Effect.try(() => process.kill(pid, 'SIGKILL')))
  // It follows no links. What it can't delete now goes at the next start.
  yield* Effect.ignore(Effect.tryPromise(() => rm(folder, { recursive: true, force: true, maxRetries: 3 })))
})

/** An empty folder that goes with the scope, and what still runs there. */
export const makeFolder = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(join(HOME, `hearthside-${process.pid}-`))),
  removeFolder,
)

/** What a crash left behind. */
export const sweep = Effect.gen(function* () {
  for (const name of yield* Effect.promise(() => readdir(HOME))) {
    const pid = Number(NAME.exec(name)?.[1])
    if (pid > 0 && !isRunning(pid)) yield* removeFolder(join(HOME, name))
  }
})
