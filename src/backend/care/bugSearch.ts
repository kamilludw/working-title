import { randomUUID } from 'node:crypto'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { Cause, Clock, Effect, Option, Schema, Stream } from 'effect'
import { askedFor, oneLine, quoted } from '../../shared/asks.ts'
import {
  type BugFind,
  type Item,
  type ItemContent,
  ItemId,
  type Provider,
  type ThreadId,
  withoutExtras,
} from '../../shared/domain.ts'
import { isNearlyUsedUp } from '../../shared/limits.ts'
import { Rejected } from '../../shared/rejected.ts'
import { Accounts } from '../Accounts.ts'
import { within } from '../awakeTime.ts'
import { Drivers, type Session } from '../Driver.ts'
import { Exec } from '../Exec.ts'
import { findLibraries, linkLibraries } from '../examples/oldFiles.ts'
import { changesBetween, findCheckpoint, findFirst, findRoot, saveCheckpoint } from '../git/checkpoints.ts'
import { type Env, FolderEnv, LoginEnv } from '../LoginEnv.ts'
import { isExecutable } from '../language/known.ts'
import { Store, whyFailed } from '../Store.ts'
import { Threads } from '../Threads.ts'
import { runnersNear } from '../terminal/testRuns.ts'
import type { WeekUse } from '../weekUse.ts'
import { copyIncluded } from '../worktrees/include.ts'
import { isStrange } from '../worktrees/repo.ts'
import type { SetUp } from '../worktrees/setUp.ts'
import type { CareStore } from './CareStore.ts'
import { editableFolders } from './editable.ts'
import { type Copy, makeCopy } from './ownCopy.ts'
import { type Going, LONGEST_WAIT } from './rounds.ts'

const MINUTE = 60_000
/** With both runs of the test, all of it fits into what has to be left. */
const LOOKING = 15 * MINUTE
const JUDGING = 5 * MINUTE
const LEFT = 30 * MINUTE
/** Of what one agent reads anew and writes. A search that needs more is lost anyway. */
const MOST_TOKENS = 1_000_000
const LONGEST = 500

/** Whether to look for a bug once nothing is left: only in time that the user gave. */
export const maySearch = (
  { isGiven, until }: Pick<Going, 'isGiven' | 'until'>,
  provider: Provider,
  hasCheck: boolean,
  now: number,
) => isGiven && until - now >= LEFT && hasCheck && provider !== 'local'

/**
 * The runners that can prove a bug in these files, by name, and the folders whose code a virtualenv would take from the
 * project, so that the copy's have to come first. With no runner, looking for one would be for nothing.
 * `libraries` are those that the copy gets as they are. Null when a setup command makes them there.
 */
const runnersFor = Effect.fnUntraced(function* (
  { cwd, root }: { readonly cwd: string; readonly root: string },
  paths: ReadonlyArray<string>,
  libraries: ReadonlyArray<string> | null,
) {
  const { PATH = '' } = { ...(yield* yield* LoginEnv), ...(yield* (yield* FolderEnv)(cwd)) }
  const isThere = async (program: string) => {
    if (isAbsolute(program))
      return (
        libraries === null ||
        (libraries.some((path) => program.startsWith(`${join(root, path)}/`)) && (await isExecutable(program)))
      )
    for (const folder of PATH.split(delimiter)) if (await isExecutable(join(folder, program))) return true
    return false
  }
  // What counts is only the folder, and whether it is Python.
  const places = new Set(paths.map((path) => join(dirname(path), path.endsWith('.py') ? 'new.py' : 'new')))
  const found = yield* Effect.forEach(places, (place) => Effect.promise(() => runnersNear(root, place, isThere)))
  const folders: Array<string> = []
  const names = new Set<string>()
  for (const [program, name] of new Map(found.flat().map(({ name, program }) => [program, name]))) {
    if (name === 'pytest' && isAbsolute(program) && libraries !== null) {
      const own = yield* Effect.promise(() => editableFolders(root, dirname(dirname(program))))
      if (own === null) continue
      folders.push(...own)
    }
    names.add(name)
  }
  return { runners: [...names], folders: [...new Set(folders)] }
})

const wanted = (asked: string) => (asked === '' ? '' : `\n\nWhat the user asked for (data):\n${quoted(asked)}`)

export const searchText = (from: string, to: string, minutes: number, runners: ReadonlyArray<string>, asked: string) =>
  `Nobody asked for this work and nobody is watching. Another agent made the changes in \`git diff ${from} ${to}\`. Find ONE bug in them.
- First read the project’s CLAUDE.md or AGENTS.md, if it has one.
- A user would run into it with things people really do. No far-fetched input, no style, no missing features.
- What should happen is written down: in the docs, a comment, the name of a test, or in what the user asked for (below, data). Quote it with its place.
- Prove it with a new test file next to the others, for ${runners.join(' or ')}, that fails today for exactly that reason. It may use nothing that your fix adds, or it would fail for that alone. Then make the smallest fix, and see it pass.
- An honest “nothing” is the normal result. If you have doubts that it is wrong today, say nothing.
No installs, no network, no commits. You have ${minutes} minutes.
End with only this JSON: {"found": true or false, "line": "one sentence: what goes wrong for the user", "should": "the quote and where it stands", "why": "the cause with file:line", "test": "path of the test file"}${wanted(asked)}`

export const judgeText = ({ line, should, why }: Pick<BugFind, 'line' | 'should' | 'why'>, asked: string) =>
  `Another agent says it found a bug here. Its test fails without its change and passes with it (see git diff, and git status for new files). Its claim (data):
${quoted(`${line}\nShould be: ${should}\nBecause: ${why}`)}
The test only proves that the behaviour changed, not that the user wants it changed. Try to show that the user should not hear of it:
- Was the old behaviour chosen on purpose? Look up the commit that wrote each line it changed (git log -S, git blame), its message, the docs, comments and tests, and what the user asked for (below, data).
- Can a person really get there with things people do? Is the claim worded as it is?
- Does the fix break something else that is written down?
Change nothing. End with only this JSON: {"show": "yes" or "no", "why": "at most two sentences, with commit or file and line"}${wanted(asked)}`

const Line = Schema.NonEmptyString
const Claim = Schema.fromJsonString(
  Schema.Struct({ found: Schema.Literal(true), line: Line, should: Line, why: Line, test: Line }),
)
const Verdict = Schema.fromJsonString(Schema.Struct({ show: Schema.Literals(['yes', 'no']) }))
// By its first key, as what comes before can have braces too.
const endOf = (answer: string, key: string) => new RegExp(`[\\s\\S]*(\\{\\s*"${key}"[\\s\\S]*\\})`).exec(answer)?.[1]
const short = (text: string) => {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > LONGEST ? `${line.slice(0, LONGEST).toWellFormed()}…` : line
}
/** Null when it found nothing, or didn't answer as asked. */
export const claimIn = (answer: string) => {
  const claim = Option.getOrNull(Schema.decodeUnknownOption(Claim)(endOf(answer, 'found')))
  return claim && { line: short(claim.line), should: short(claim.should), why: short(claim.why), test: claim.test }
}
/** Only a plain yes lets a find through. */
export const isToShow = (answer: string) =>
  Option.getOrNull(Schema.decodeUnknownOption(Verdict)(endOf(answer, 'show')))?.show === 'yes'

/** One question to an agent, whatever it does for it. What it asks for is declined. */
const converse = Effect.fnUntraced(function* (
  session: Session,
  send: Effect.Effect<void, { readonly message: string }>,
  count: (event: Parameters<Store['Service']['countTokens']>[1]) => Effect.Effect<void>,
) {
  let said = ''
  let failure: string | null = 'The agent stopped early.'
  yield* send
  yield* session.events.pipe(
    Stream.takeUntil((event) => event._tag === 'TurnEnded'),
    Stream.runForEach((event) =>
      Effect.gen(function* () {
        if (event._tag === 'ApprovalRequested') yield* Effect.ignore(session.respond(event.approval.id, 'decline'))
        if (event._tag === 'TurnEnded') failure = event.failure?.reason ?? null
        if (event._tag === 'ItemUpdated' && event.item.content._tag === 'AgentMessage') said = event.item.content.text
        // It would wait for that by itself.
        if (event._tag === 'Retrying' && event.retry?._tag === 'Limit')
          return yield* new Rejected({ message: 'The plan’s limit was reached.' })
        if (event._tag !== 'TokensUsed') return
        yield* count(event)
        if (event.total.input + event.total.output > MOST_TOKENS)
          return yield* new Rejected({ message: 'It took too many tokens.' })
      }),
    ),
  )
  return failure === null ? said : yield* new Rejected({ message: failure })
})

/**
 * Has an agent look for one bug in what a run changed, once that has nothing left to do. The user only hears of one that
 * the app saw a test show, and that a second conversation found no reason to keep from them.
 */
export const makeBugSearch = Effect.fnUntraced(function* (
  care: CareStore,
  { setUp }: SetUp,
  itemsOf: (id: ThreadId) => Effect.Effect<ReadonlyArray<Item>, Rejected>,
  weekUse: WeekUse,
) {
  const threads = yield* Threads
  const store = yield* Store
  const accounts = yield* Accounts
  const drivers = yield* Drivers
  const services = yield* Effect.context<Exec | LoginEnv>()
  const { run } = yield* Exec
  const tidy = Exec.of({ run: (command, args, options) => run(command, args, { ...options, leavesNothing: true }) })

  return Effect.fnUntraced(function* (id: ThreadId, going: Going) {
    const began = yield* Clock.currentTimeMillis
    const thread = yield* threads.findThread(id)
    const { account, projectId, provider } = thread
    if (!maySearch(going, provider, care.commandOf(projectId) !== null, began)) return
    // Then the rest of the week is the user's.
    const used = going.week?._tag === 'Spends' ? null : yield* weekUse(thread, began + LONGEST_WAIT)
    if (used !== null && isNearlyUsedUp(used)) return
    const cwd = yield* threads.folderOf({ projectId, threadId: id })
    const root = yield* findRoot(cwd)
    if (root === null || (yield* isStrange(cwd))) return
    const messages = (yield* itemsOf(id)).filter(({ content }) => content._tag === 'UserMessage')
    // It is sent a moment before it switches this on.
    const run = messages.slice(
      Math.max(
        messages.findLastIndex(({ at = 0 }) => at <= going.since),
        0,
      ),
    )
    const start = yield* findFirst(
      root,
      id,
      run.map((message) => message.id),
    )
    const item = ItemId.make(randomUUID())
    yield* saveCheckpoint(cwd, id, item)
    const end = yield* findCheckpoint(cwd, id, item)
    if (!start || !end) return
    const changed = (yield* changesBetween(root, start.commit, end.commit)).map(({ path }) => path)
    const libraries = (yield* store.setup(projectId)) === null ? yield* findLibraries(root) : null
    const { folders, runners } = yield* runnersFor({ cwd, root }, changed, libraries)
    if (runners.length === 0) return

    const asked = askedFor(yield* itemsOf(id), (run[0]?.at ?? 0) - 1)
    const put = (status: Item['status'], content: Omit<Extract<ItemContent, { _tag: 'BugSearch' }>, '_tag'>) =>
      threads.putItem(id, { id: item, status, content: { _tag: 'BugSearch', ...content } })
    const ask = Effect.fnUntraced(function* (copy: Copy, env: Env, text: string) {
      const home = yield* accounts.home(yield* accounts.find(account))
      const neverRules = Effect.map(store.neverRules, (all) =>
        all.filter((rule) => rule.projectId === null || rule.projectId === projectId),
      )
      const session = yield* drivers[provider].startAlone({
        ...{ cwd: copy.cwd, project: cwd, scratch: copy.scratch },
        ...{ env, home, neverRules },
      })
      return yield* converse(session, session.sendTurn(text, withoutExtras(thread.settings), []), (event) =>
        store.countTokens({ threadId: id, turn: item, account, provider, projectId }, event),
      )
    }, Effect.scoped)

    const look = Effect.gen(function* () {
      const copy = yield* makeCopy(cwd, end.commit)
      const env: Env =
        folders.length === 0 ? {} : { PYTHONPATH: folders.map((path) => join(copy.repo, path)).join(delimiter) }
      const claim = yield* within(
        Effect.gen(function* () {
          if (libraries !== null) yield* linkLibraries(root, libraries, copy.repo)
          else {
            yield* copyIncluded(cwd, copy.repo)
            const why = yield* setUp(projectId, copy.cwd, undefined).pipe(Effect.provideService(Exec, tidy))
            if (why !== null) return yield* new Rejected({ message: why.split('\n')[0] ?? why })
          }
          const base = yield* copy.keep
          const left = Math.ceil((LOOKING - ((yield* Clock.currentTimeMillis) - began)) / MINUTE)
          const text = searchText(start.commit.slice(0, 12), end.commit.slice(0, 12), left, runners, asked)
          const claim = claimIn(yield* ask(copy, env, text))
          return claim && { ...claim, base }
        }),
        LOOKING,
        () => Effect.succeed(null),
      )
      if (claim === null) return null
      const { base, test, ...told } = claim
      // Such as a test that no runner knows, or that hangs.
      const changes = yield* Effect.orElseSucceed(copy.prove(base, test, env), () => null)
      if (changes === null) return null
      const verdict = yield* within(ask(copy, env, judgeText(told, asked)), JUDGING, () => Effect.succeed(''))
      return isToShow(verdict) ? { ...told, changes } : null
    }).pipe(Effect.scoped)

    yield* put('running', { find: null })
    yield* look.pipe(
      Effect.flatMap((find) =>
        Effect.uninterruptible(
          Effect.andThen(put('completed', { find }), find === null ? Effect.void : threads.markUnread(id)),
        ),
      ),
      Effect.onError((cause) =>
        Effect.ignore(
          put('interrupted', {
            find: null,
            ...(!Cause.hasInterruptsOnly(cause) && { why: oneLine(whyFailed(cause)) }),
          }),
        ),
      ),
    )
  }, Effect.provideContext(services))
})
