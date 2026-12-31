import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Deferred, Effect, Fiber, Layer, Queue, Schedule, Stream } from 'effect'
import {
  ApprovalId,
  type Catalog,
  type Item,
  type ItemContent,
  ItemId,
  isRefusal,
  type PlanStep,
  PROVIDER_NAMES,
  type Provider,
  type Question,
  UNSET,
} from '../shared/domain.ts'
import { toFindings } from '../shared/findings.ts'
import { refusal, refusedBy } from '../shared/neverRun.ts'
import { REVIEW_TOOL } from '../shared/secondOpinion.ts'
import { clearedBy, SUMMARISED } from '../shared/transcript.ts'
import type { Workflow } from '../shared/workflow.ts'
import { APP_SERVER, type AppAccess } from './appTools/access.ts'
import { placeOf } from './bringIn/places.ts'
import { allSaid, hear } from './bringIn/said.ts'
import {
  Drivers,
  type Home,
  type Kept,
  NO_RULES,
  type ProviderDriver,
  ProviderError,
  type ProviderEvent,
  type Session,
} from './Driver.ts'

/**
 * Stands in for a real agent in UI and thread tests. Every reply echoes the message; the first word picks extras:
 * `approve` asks before running a command (`approve another` after it ran one, `approve outside` again after that printed something, `approve run ls` for another command, which a rule of the user's can stop, `approve for a subagent` for one, `approve both` two commands at once, `approve twice` the second one after the first answer), `ask` has questions (`ask otherwise` other ones with the same ids, `ask with previews` one with sketches, `ask for a password` a secret one, `ask for a subagent` those of one, `ask aside` goes on without the answer, `ask aside one` has a single one, `ask aside twice` the second one a moment after a command is approved, `ask aside later` once there is a file `~/go-on`), `delegate` uses a subagent, `screenshot` gets one from a tool (`screenshot 3` one from each of three, with `later` the last once there is a `~/go-on`), `wait` runs until interrupted or given another message, `rest 600` waits for so many seconds while a command prints, or until there is a file `~/go-on` or another message, `slow` takes a second, `hold` until there is a file `~/go-on`, which it removes (`hold 60` after so many commands that failed), `crash` kills the provider, `settings` shows
 * what the message was sent with, `write name` writes itself to a file (`write name asks` ends with a question that has replies), `toil 61 name` does too and takes that many minutes (`toil 61 name serving` leaves a server running, `toil 61 name limit` ends at a limit, `toil 61 name done` with nothing left), `ask after 60` asks after so many, `tests name` does too and runs tests that pass (`tests name pnpm lint` with that command), `outside /path` to one anywhere, as a change (`outside /path unseen` as a subagent, which has no step in the chat), `force-push main` says that a command did so to a branch, `git restore docs/` runs just that, `say text` replies with only that, `guess commit this` guesses that the user writes that next (`guess commit this asks` after a question that has replies, `guess commit this writes` after it wrote a file), `grow 90` writes a reply of so many paragraphs, one after another (`grow 90 more` 20 further ones once there is a `~/go-on`; with `run`, `ask`, `fail` or `end` it runs a command, asks to, fails or just ends then, with `again` it writes as many as another item, and `leave` leaves something running, whose Stop wakes it), `aws s3 ls` runs that and misses a sign-in (with ` &` at the end it leaves something running, whose Stop wakes it), `print text` runs a command that prints that and is for making the report, `think text` thinks that until there is a `~/go-on` and then replies (`rethink text` after ten commands), `enter /path` goes to work in another folder (`enter /path name` makes a file there with a command), `elsewhere /path name` makes one with five commands in another repo (`elsewhere /path name serving` leaves a dev server running, `elsewhere /path name notice` sets something about it aside, `elsewhere /path name hold` ends once there is a `~/go-on`), `wake a b` writes `a` and leaves something running, whose Stop wakes it for a turn that writes `b` if there is one (`wake a limit` runs into the plan's limit then, `wake a limit 2026-12-31T09:30` into one that resets at that time), `serve` leaves a dev server running (`serve and print` one that prints a line, and another once there is a `~/go-on`), `test-run` runs a command that does the same and is over after another `~/go-on` (`test-run left` ends its turn before), `timer 60` sets one for in so many minutes, `forward 2` puts the app's clock forward by so many, `work` shows a plan and does things until interrupted, `/compact` goes on from a summary of 21,000 tokens, `/clear` forgets all of it, `limit 60` runs into a plan's limit that resets after so many seconds, or at a time like `2026-12-31T09:30` (`limit` alone doesn't say when, `limit 60 name` makes a file first), `busy` into a service that is, `offline` into one that can’t be reached, `expired` into a login that no longer works, `remind 2026-12-31T09:30 look` sets a follow-up with the app's tool and says what came back (`remind 180 look` in so many minutes), `watch 120 cat left` has the app run that script every so many minutes (`watch 2026-12-31T09:30 cat left` once more then), `notice title: text` sets that aside for the user (without a text it takes it back), `recall words` looks for them in earlier chats and reads the first, `reviewed` has the other agent review the changes and says what that found (which does what `~/reviewer` has, or echoes the request), `retry` waits for one, `nearly` uses up most of the plan (`nearly 100` all of it, until there is a file `~/plan-reset`). `todo write a, busy, hello` does the first of these, and the next each time that the app keeps it going, until nothing is left. Asked to fix a check, it adds a line to `fixes.txt`, or runs the project’s `on-fix.sh`; asked about files that are gone, it runs `on-gone.sh`. While planning, every message only gets a proposal. Every reply fills a fifth of the context. An added account signs in with the code `ok`. Asked to look for a bug, it says what the project’s `on-search.sh` prints, and of a find what `on-judge.sh` does: `wait` never ends, `limit` fails, `ask` first asks for something. Asked on the side, it
 * echoes too, never answers what ends with `for ever`, and needs a tool for `in the file`. Asked what a reply left out, it says what is in the project's `left-out.txt`, half a minute later when that begins with `later`. A draft says
 * which model wrote it, and two answers to one question say the same unless there is a `differs`, of an answer to be shortened the first half stays unless there is a `without numbers`; `crash` and `wait` anywhere in its request do what they say. What was begun elsewhere is in the
 * file `HEARTHSIDE_CONVERSATIONS`, by agent; while there is a file `~/still-reading`, a search says that it reads them. With a file `~/no-local-models` there are none on this computer, with
 * `~/another-local-model` there are two, with `~/no-guesses` Claude's own settings have turned guesses off, with
 * `~/signed-out` the user's own logins are gone, with `~/saved-reset` (`reset 1`, `noEffect 2`) Codex's week is used up, with `~/sign-in-ends` (`48`) Claude's sign-in ends in so many hours, with `~/no-agent` no agent starts, with `~/slow-again` what Claude does again waits for a `~/go-on`, and Claude's models are only told once
 * `~/slow-models` is gone, those of others once `~/slow-local-models` or `~/slow-codex-models` is.
 */
const HOUR = 3_600_000
/** Each one adds a percent to the usage. */
let turns = 0
/** By folder: what it was told to do and hasn't begun. */
const todos = new Map<string, ReadonlyArray<string>>()
/** Of the 5 hours, in percent. */
let used = 80
const goOn = join(homedir(), 'go-on')
const untilGoOn = Effect.sleep('50 millis').pipe(
  Effect.repeat({ until: () => existsSync(goOn) }),
  Effect.andThen(Effect.promise(() => rm(goOn))),
)
/** What using a saved reset of Codex does, and how many there are, like `reset 1`. While it is there the week is used up. */
const savedReset = join(homedir(), 'saved-reset')
const loginOf = (home: string) => join(home, 'login')
const isSignedIn = (home: Home) =>
  home === null ? !existsSync(join(homedir(), 'signed-out')) : home.endsWith('local') || existsSync(loginOf(home))
/** `said` are the replies, if not just the one. */
type Conversation = Kept & { readonly said?: ReadonlyArray<string> }
const itemsOf = ({ at, said = ['Answered in a terminal.'], title }: Conversation): ReadonlyArray<Item> => {
  const item = (name: string, content: ItemContent): Item => ({
    id: ItemId.make(name),
    status: 'completed',
    content,
    at,
  })
  return [
    item('asked', { _tag: 'UserMessage', text: title }),
    item('looked', { _tag: 'Command', command: 'ls', output: 'README.md' }),
    ...said.map((text, nth) => item(`answered ${nth}`, { _tag: 'AgentMessage', text })),
  ]
}
const keptBy = (provider: Provider) => {
  const file = process.env.HEARTHSIDE_CONVERSATIONS
  if (file === undefined) return []
  const all: Partial<Record<Provider, ReadonlyArray<Conversation>>> = JSON.parse(readFileSync(file, 'utf8'))
  return all[provider] ?? []
}
const AGAIN: ReadonlyArray<ItemContent> = [
  { _tag: 'Command', command: 'gh pr create --draft --title "Add hours to parseDuration"', output: '' },
  { _tag: 'AgentMessage', text: 'Shall it be a draft?\n\nYour note says so.' },
  { _tag: 'FileChange', changes: [{ path: 'docs/hours.md', kind: 'update', diff: '+Hours' }] },
  { _tag: 'Command', command: 'gh pr create --title "Hours in parseDuration"', output: '' },
]
const partsAt = (turn: number) => [
  {
    name: 'Conversation',
    tokens: 40_000 * turn - 15_000,
    inside: [
      { name: 'Read', tokens: 20_000 },
      { name: 'Your messages', tokens: 40_000 * turn - 35_000 },
    ],
  },
  { name: 'System prompt', tokens: 15_000, inside: [] },
]
const driver = (provider: Provider): ProviderDriver => ({
  conversations: (home) =>
    process.env.HEARTHSIDE_CONVERSATIONS && !isSignedIn(home)
      ? new ProviderError({ message: 'Not signed in.' })
      : Effect.sync(() => keptBy(provider)),
  search: (words, among) => {
    return Stream.fromEffectSchedule(
      Effect.sync(() => {
        const said = new Map(keptBy(provider).map((one) => [one.id, allSaid(itemsOf(one))]))
        return {
          found: among.flatMap(({ id, names }) => {
            const heard = hear(said.get(id) ?? [], names, words)
            return heard ? [{ ...heard, id }] : []
          }),
          cut: false,
          reading: existsSync(join(homedir(), 'still-reading')),
        }
      }),
      Schedule.spaced('100 millis'),
    ).pipe(Stream.takeUntil(({ reading }) => !reading))
  },
  adopt: (id, places) =>
    Effect.suspend(() => {
      const kept = keptBy(provider).find((other) => other.id === id)
      const cwd = kept ? placeOf(kept.cwd, places) : null
      if (!kept || cwd === null) return new ProviderError({ message: 'It is gone.' })
      return Effect.succeed({ providerThreadId: `copy of ${id}`, cwd, title: kept.title, items: itemsOf(kept) })
    }),
  ...(provider === 'claude' && {
    askAgain: () =>
      existsSync(join(homedir(), 'no-agent'))
        ? new ProviderError({ message: 'The fake agent did not start.' })
        : Effect.as(existsSync(join(homedir(), 'slow-again')) ? untilGoOn : Effect.void, AGAIN),
  }),
  copyUpTo: ({ message, providerThreadId }) => Effect.succeed(`${providerThreadId} before ${message}`),
  forget: () => Effect.void,
  status: (home) =>
    Effect.sync(() =>
      isSignedIn(home)
        ? {
            _tag: 'SignedIn',
            ...(existsSync(join(home ?? homedir(), 'no-guesses')) && { noGuesses: true as const }),
            ...(provider === 'claude' &&
              existsSync(join(home ?? homedir(), 'sign-in-ends')) && {
                endsAt: Date.now() + Number(readFileSync(join(home ?? homedir(), 'sign-in-ends'), 'utf8')) * HOUR,
              }),
            ...(home === null && { command: `${provider} login` }),
            as: provider === 'local' ? 'Ollama: qwen3.8:27b' : home === null ? 'me@home.example' : 'me@work.example',
          }
        : { _tag: 'SignedOut', command: home === null ? `${provider} login` : null },
    ),
  signIn: (home, codes) =>
    Stream.concat(
      Stream.succeed({ _tag: 'Link', url: 'https://example.com/sign-in' } as const),
      codes.pipe(
        Stream.takeUntil((code) => code === 'ok'),
        Stream.filter((code) => {
          if (code === 'ok') writeFileSync(loginOf(home), '')
          return code !== 'ok'
        }),
        Stream.map((code) => ({ _tag: 'CodeRejected', reason: `${code} is not the code.` }) as const),
      ),
    ),
  signOut: (home) => Effect.promise(() => rm(loginOf(home))),
  models: (_, home) =>
    isSignedIn(home)
      ? Effect.sync(
          () => !existsSync(join(homedir(), provider === 'claude' ? 'slow-models' : `slow-${provider}-models`)),
        ).pipe(
          Effect.repeat({ until: (isThere) => isThere, schedule: Schedule.spaced('50 millis') }),
          Effect.as(
            provider === 'local' && existsSync(join(homedir(), 'no-local-models'))
              ? { ...CATALOGS.local, models: [] }
              : provider === 'local' && existsSync(join(homedir(), 'another-local-model'))
                ? {
                    ...CATALOGS.local,
                    models: [...CATALOGS.local.models, { ...plain, id: 'gpt-oss:20b', name: 'gpt-oss:20b' }],
                  }
                : CATALOGS[provider],
          ),
        )
      : new ProviderError({ message: `${PROVIDER_NAMES[provider]} is not signed in. Sign in under Settings.` }),
  skills: (_, home) =>
    isSignedIn(home)
      ? Effect.succeed([
          { name: 'find-skills', description: 'Finds and installs skills' },
          { name: 'pdf:pdf', description: `Reads PDF files with ${PROVIDER_NAMES[provider]}` },
        ])
      : new ProviderError({ message: `${PROVIDER_NAMES[provider]} is not signed in. Sign in under Settings.` }),
  draft: ({ instructions, settings, text }) => {
    if (instructions.startsWith('You get the first message'))
      return Effect.succeed(/name it (.+)/.exec(text)?.[1] ?? '')
    if (text.includes('crash')) return new ProviderError({ message: 'The fake agent crashed.' })
    if (text.includes('wait')) return Effect.never
    if (instructions.startsWith('You get what a coding agent wrote')) {
      const numbers = [...text.matchAll(/\[(\d+)\] /g)].map(([, at]) => at)
      const some = numbers.slice(0, Math.ceil(numbers.length / 2)).join(', ')
      return Effect.succeed(text.includes('without numbers') ? 'Keep all of it.' : some)
    }
    if (instructions.startsWith('An agent worked on')) {
      const line = Effect.succeed('a retry inside the worker. The upload tests failed.')
      return text.includes('slow') ? Effect.delay(line, '2 seconds') : line
    }
    if (instructions.startsWith('Two people answered')) {
      const verdict = text.includes('differs') ? 'different' : 'same'
      return Effect.succeed(JSON.stringify({ a: 'One.', b: 'the 13:38 change broke PayPal orders.', verdict }))
    }
    if (instructions.startsWith('You change a few lines'))
      return Effect.succeed(
        text.includes('impossible') ? 'There is nothing to do.' : `<new>\n  // Written by ${settings.model}.\n</new>`,
      )
    return Effect.succeed(`Say what changed\n\nWritten by ${settings.model}.`)
  },
  usage: (home) => {
    if (provider === 'local') return Effect.succeed({ limits: [], allowed: true })
    if (!isSignedIn(home)) return new ProviderError({ message: 'Not signed in.' })
    if (home === null && provider === 'codex' && existsSync(savedReset)) {
      const [, count] = readFileSync(savedReset, 'utf8').split(' ')
      const first = { id: 'saved', until: Date.now() + 74 * HOUR }
      return Effect.succeed({
        limits: [{ period: 'Week', model: null, percent: 100, resetsAt: Date.now() + 26 * HOUR }],
        allowed: false,
        ...(Number(count) > 0 && { resets: { count: Number(count), first } }),
      })
    }
    if (home !== null || provider === 'codex')
      return Effect.succeed({
        limits: [{ period: 'Week', model: null, percent: 12, resetsAt: Date.now() + 26 * HOUR }],
        allowed: true,
      })
    const isReset = existsSync(join(homedir(), 'plan-reset'))
    const limits = [
      { period: '5 hours', model: null, percent: isReset ? 0 : used, resetsAt: Date.now() + 1.5 * HOUR },
      // Never so much that something else happens in the tests of a long file.
      { period: 'Week', model: null, percent: Math.min(27 + turns, 90), resetsAt: Date.now() + 96 * HOUR },
      { period: 'Week', model: 'Fable', percent: isReset ? 0 : 95, resetsAt: null },
    ]
    return Effect.succeed({ limits, allowed: true })
  },
  useReset: () =>
    Effect.sync(() => {
      const [outcome = '', count] = readFileSync(savedReset, 'utf8').split(' ')
      if (outcome === 'reset') rmSync(savedReset)
      if (outcome === 'noEffect') writeFileSync(savedReset, `noEffect ${Number(count) - 1}`)
      return outcome === 'nothingToReset' || outcome === 'noCredit' ? outcome : 'reset'
    }),
  startAlone: ({ cwd, env: extra }) =>
    Effect.gen(function* () {
      const scope = yield* Effect.scope
      const events = yield* Queue.make<ProviderEvent, ProviderError>()
      const answered = yield* Deferred.make<void>()
      const end = (text: string): ReadonlyArray<ProviderEvent> => {
        const total = { input: 9_000, cached: 0, output: 1_500, cost: null }
        const failure = text === 'limit\n' ? { reason: 'You’ve hit your limit.' } : null
        const content = { _tag: 'AgentMessage', text } as const
        return [
          { _tag: 'ItemUpdated', item: { id: ItemId.make('said'), status: 'completed', content } },
          { _tag: 'TokensUsed', conversation: randomUUID(), total, first: total },
          { _tag: 'TurnEnded', failure },
        ]
      }
      const none = new ProviderError({ message: 'Not when alone.' })
      return {
        providerThreadId: 'alone',
        events: Stream.fromQueue(events),
        sendTurn: (text, settings) =>
          Effect.gen(function* () {
            const script = text.startsWith('Another agent says') ? 'on-judge.sh' : 'on-search.sh'
            const env = { ...process.env, ...extra, ASKED: text, MODEL: settings.model ?? '' }
            const said = existsSync(join(cwd, script))
              ? yield* Effect.promise(() => promisify(execFile)('/bin/sh', [script], { cwd, env }))
              : { stdout: '{"found": false}' }
            if (said.stdout === 'wait\n') return
            if (said.stdout.startsWith('ask\n')) {
              const id = ApprovalId.make(randomUUID())
              const about = { title: 'Run', detail: 'git push', reason: null, options: ['accept', 'decline'] } as const
              yield* Queue.offer(events, { _tag: 'ApprovalRequested', approval: { _tag: 'Action', id, ...about } })
              yield* Deferred.await(answered)
            }
            yield* Queue.offerAll(events, end(said.stdout))
          }).pipe(Effect.forkIn(scope), Effect.asVoid),
        respond: (_, answer) => (answer === 'decline' ? Deferred.succeed(answered, undefined) : none),
        interrupt: Effect.void,
        steer: () => none,
        stopTask: () => Effect.void,
        askSide: () => none,
        isNeeded: Effect.succeed(false),
      } satisfies Session
    }),
  start: ({ aroundCommand, cwd, env, grants, isFromElsewhere, neverRules = NO_RULES, permission, resume, tools }) =>
    Effect.gen(function* () {
      if (existsSync(join(homedir(), 'no-agent')))
        return yield* new ProviderError({ message: 'The fake agent did not start.' })
      const scope = yield* Effect.scope
      const events = yield* Queue.make<ProviderEvent, ProviderError>()
      let turn = 0
      const conversation = randomUUID()
      const id = (name: string) => ItemId.make(`${resume === null ? 'new' : 'resumed'}-${Date.now()}-${turn}/${name}`)
      const emit = (...all: ReadonlyArray<ProviderEvent>) => Queue.offerAll(events, all)
      let wakeUp: Effect.Effect<void> = Effect.void
      let isServing = false
      let endWorkflow: Effect.Effect<void> = Effect.void
      let endSubagent: Effect.Effect<void> = Effect.void
      let isWaiting = false
      let endRest: Effect.Effect<unknown> = Effect.void
      /** Or a rest that is over would take the `~/go-on` meant for the next one. */
      let resting: Fiber.Fiber<unknown> | null = null
      const leaveRest = Effect.suspend(() => (resting ? Fiber.interrupt(resting) : Effect.void))
      /** What comes after the first of two answers. */
      let afterFirst: Effect.Effect<unknown> | null = null
      let command: Item = {
        id: id('command'),
        status: 'running',
        content: { _tag: 'Command', command: '', output: '' },
      }

      const finish = (text: string) => {
        const reply = id('reply')
        const item = (status: Item['status'], text: string): ProviderEvent => ({
          _tag: 'ItemUpdated',
          item: { id: reply, status, content: { _tag: 'AgentMessage', text } },
        })
        return emit(
          item('running', ''),
          ...text.split(/(?<= )/).map((word): ProviderEvent => ({ _tag: 'ItemDelta', itemId: reply, text: word })),
          item('completed', text),
          {
            _tag: 'ContextUsed',
            context: { used: 40_000 * turn, size: 200_000, ...(provider === 'claude' && { parts: partsAt(turn) }) },
          },
          tokensUsed(turn),
          { _tag: 'TurnEnded', failure: null },
        )
      }
      const tokensUsed = (turn: number): ProviderEvent => {
        const cost = provider === 'claude' ? 0.21 * turn : null
        const total = { input: 9_000 * turn, cached: 120_000 * turn, output: 1_500 * turn, cost }
        return { _tag: 'TokensUsed', conversation, total, first: total }
      }

      return {
        providerThreadId: resume === null ? 'fake-thread' : isFromElsewhere ? `copy of ${resume}` : resume,
        events: Stream.fromQueue(events),
        sendTurn: (given, settings, before, images = [], planning = false) =>
          Effect.gen(function* () {
            const isRound = given.includes('begin your reply with the line “Nothing left.”')
            const todo = given.startsWith('todo ') ? given.slice(5).split(', ') : isRound ? todos.get(cwd) : undefined
            if (todo) todos.set(cwd, todo.slice(1))
            const reviewer = join(homedir(), 'reviewer')
            const isReview = /^(Review (the changes|what this branch)|The files were worked on)/.test(given)
            const told = isReview && existsSync(reviewer) ? readFileSync(reviewer, 'utf8') : given
            const message = todo?.[0] ?? (isRound ? 'say Nothing left.\nI chose for you.' : told)
            turn++
            turns++
            // Whether a message that was stopped at once had arrived is a matter of milliseconds.
            const heard = before.filter(
              (news) => !/^<(not_received|before_you_start|nobody_there|scheduled)>/.test(news),
            )
            const text = [...heard, message, ...(images.length > 0 ? [`[images: ${images.length}]`] : [])].join('\n\n')
            const word = text.split(' ', 1)[0]
            isWaiting = word === 'wait' || word === 'rest' || message === 'ask aside'
            yield* emit({ _tag: 'TurnStarted' })
            if (planning) {
              const content = { _tag: 'Proposal', text: `## Plan\n1. ${text}\n2. Test it` } as const
              yield* emit({ _tag: 'ItemUpdated', item: { id: id('proposal'), status: 'completed', content } })
              return yield* finish('What do you think?')
            }
            const by = message.endsWith(' for a subagent') ? { by: 'Check the migrations' } : {}
            switch (word) {
              case 'wait':
                return
              case 'rest': {
                const seconds = Number(message.slice(5))
                const [wait, print] = [id('wait'), id('print')]
                const item = (status: Item['status']): ProviderEvent => ({
                  _tag: 'ItemUpdated',
                  item: { id: wait, status, content: { _tag: 'Tool', name: 'Wait', input: '', output: '' } },
                  ...(status === 'running' && { restsUntil: Date.now() + seconds * 1_000 }),
                })
                endRest = emit(item('completed'))
                yield* emit(
                  {
                    _tag: 'ItemUpdated',
                    item: {
                      id: print,
                      status: 'running',
                      content: { _tag: 'Command', command: 'pnpm dev', output: '' },
                    },
                  },
                  item('running'),
                  { _tag: 'ItemDelta', itemId: print, text: 'Ready on port 5173\n' },
                )
                resting = yield* Effect.forkIn(Effect.andThen(untilGoOn, endRest), scope)
                return
              }
              case 'slow':
                yield* Effect.forkIn(Effect.delay(finish('Done at last.'), '1 second'), scope)
                return
              case '/clear':
                return yield* emit(
                  { _tag: 'Notice', text: clearedBy('claude') },
                  { _tag: 'StartedOver', readsMemory: true },
                  { _tag: 'ContextUsed', context: null },
                  { _tag: 'TurnEnded', failure: null },
                )
              case '/compact':
                return yield* emit(
                  { _tag: 'Notice', text: SUMMARISED.claude, summary: { text: SUMMARY, keptLast: true } },
                  { _tag: 'StartedOver', readsMemory: true },
                  { _tag: 'ContextUsed', context: { used: 21_000, size: 200_000 } },
                  { _tag: 'TurnEnded', failure: null },
                )
              case 'shorten':
                yield* emit({
                  _tag: 'Notice',
                  text: SUMMARISED.claude,
                  summary: { text: SUMMARY, keptLast: true },
                })
                return yield* finish('Shortened.')
              case 'think':
              case 'rethink':
              case 'hold': {
                const isThought = word !== 'hold'
                const own = id('thought')
                const thought = (status: Item['status']): ProviderEvent => ({
                  _tag: 'ItemUpdated',
                  item: {
                    id: own,
                    status,
                    content: { _tag: 'Reasoning', text: message.slice(message.indexOf(' ') + 1) },
                  },
                })
                const looks = word === 'rethink' ? 10 : word === 'hold' ? Number(message.slice(5)) || 0 : 0
                for (let at = 1; at <= looks; at++)
                  yield* emit({
                    _tag: 'ItemUpdated',
                    item: {
                      id: id(`look-${at}`),
                      status: word === 'hold' ? 'failed' : 'completed',
                      content: { _tag: 'Command', command: `ls ${at}`, output: '' },
                    },
                  })
                if (isThought) yield* emit(thought('running'))
                const done = isThought ? emit(thought('completed')) : Effect.void
                yield* Effect.forkIn(Effect.all([untilGoOn, done, finish('Done at last.')]), scope)
                return
              }
              case 'serve':
                isServing = true
                yield* emit({ _tag: 'BackgroundChanged', tasks: [{ id: 'server', name: 'pnpm dev' }] })
                if (message === 'serve and print') {
                  const print = (line: string) =>
                    Effect.suspend(() => emit({ _tag: 'TaskPrinted', printed: { id: 'server', line, at: Date.now() } }))
                  yield* print('Ready on port 5173')
                  yield* Effect.forkIn(Effect.andThen(untilGoOn, print('GET /cart 200')), scope)
                }
                return yield* finish('It runs.')
              case 'test-run': {
                const own = id('test')
                const isLeft = message.endsWith(' left')
                const item = (status: Item['status'], output: string): ProviderEvent => ({
                  _tag: 'ItemUpdated',
                  item: { id: own, status, content: { _tag: 'Command', command: 'pnpm test', output } },
                })
                const print = (text: string) => emit({ _tag: 'ItemDelta', itemId: own, text })
                yield* emit(item('running', ''))
                yield* print('\u2713 cart.test.ts\n')
                const steps = [
                  untilGoOn,
                  print('\u2713 rates.test.ts\n\n'),
                  untilGoOn,
                  emit(item('completed', 'Passed')),
                ]
                yield* Effect.forkIn(Effect.all([...steps, ...(isLeft ? [] : [finish('All pass.')])]), scope)
                return yield* isLeft ? finish('I report back.') : Effect.void
              }
              case 'timer':
                isServing = true
                yield* emit({
                  _tag: 'TimerChanged',
                  timer: { at: Date.now() + Number(message.split(' ')[1]) * 60_000 },
                })
                return yield* finish('I look again later.')
              case 'forward': {
                const { now } = Date
                const ahead = Number(message.split(' ')[1]) * 60_000
                Date.now = () => now() + ahead
                return yield* finish('It is later.')
              }
              case 'work':
                return yield* emit(...work(id))
              case 'settings':
                return yield* finish(JSON.stringify({ ...settings, permission, grants }))
              case 'screenshot': {
                const content = { _tag: 'Tool', name: 'web · screenshot', input: '{}', output: '[image]' } as const
                for (let left = Number(/\d+/.exec(message)?.[0] ?? 1); left > 0; left--) {
                  if (left === 1 && message.endsWith(' later')) yield* untilGoOn
                  const item = { id: id(`look ${left}`), status: 'completed', content } as const
                  yield* emit({ _tag: 'ItemUpdated', item, seen: [PIXEL] })
                }
                return yield* finish('I saw it.')
              }
              case 'port':
                return yield* finish(`On port ${env?.PORT ?? 'of its choice'}`)
              case 'git': {
                const after = aroundCommand && (yield* aroundCommand(message))
                execFileSync('/bin/sh', ['-c', message], { cwd })
                const content = { _tag: 'Command', command: message, output: '' } as const
                yield* emit({ _tag: 'ItemUpdated', item: { id: id('git'), status: 'completed', content } })
                yield* after ?? Effect.void
                return yield* finish('Done.')
              }
              case 'write':
                writeFileSync(join(cwd, message.split(' ')[1] ?? ''), message)
                return yield* finish(
                  message.endsWith(' asks') ? 'Go on?\n<replies>Yes | No</replies>' : `Wrote it. ${before.join(' ')}`,
                )
              case 'toil': {
                const [, minutes = '', file, how] = message.split(' ')
                if (file) writeFileSync(join(cwd, file), message)
                isServing = how === 'serving'
                const failure = { reason: 'You’ve hit your session limit.' }
                const end =
                  how === 'limit'
                    ? emit({ _tag: 'TurnEnded', failure })
                    : finish(`${how === 'done' ? 'Nothing left.\n' : ''}Worked for ${minutes} minutes.`)
                yield* Effect.forkIn(Effect.delay(end, `${Number(minutes)} minutes`), scope)
                return
              }
              case 'tests': {
                const [, name = '', ...line] = message.split(' ')
                writeFileSync(join(cwd, name), message)
                const output = ' Test Files  1 passed (1)\n      Tests  3 passed (3)'
                const content = {
                  _tag: 'Command',
                  command: line.join(' ') || 'pnpm test 2>&1 | tail -20',
                  output,
                } as const
                yield* emit({ _tag: 'ItemUpdated', item: { id: id('tests'), status: 'completed', content } })
                return yield* finish('All green.')
              }
              case 'outside': {
                const [, path = '', how] = message.split(' ')
                writeFileSync(path, message)
                const step = how === 'unseen' ? null : id('outside')
                const content = { _tag: 'FileChange', changes: [{ path, kind: 'add', diff: message }] } as const
                if (step) yield* emit({ _tag: 'ItemUpdated', item: { id: step, status: 'completed', content } })
                yield* emit({ _tag: 'CallEnded', call: { _tag: 'Edit', files: [{ path }], step } })
                return yield* finish('It is there.')
              }
              case 'force-push': {
                const line = 'git push --force'
                const ref = message.split(' ')[1] ?? ''
                const output = `To github.com:acme/shop.git\n + ac67ba2...fd8eaf4 ${ref} -> ${ref} (forced update)`
                const step = id('push')
                const content = { _tag: 'Command', command: line, output } as const
                yield* emit(
                  { _tag: 'ItemUpdated', item: { id: step, status: 'completed', content } },
                  { _tag: 'CallEnded', call: { _tag: 'Command', line, output, since: Date.now(), step } },
                )
                return yield* finish('Pushed.')
              }
              case 'wake': {
                const [, now = '', then, resetsAt] = message.split(' ')
                writeFileSync(join(cwd, now), message)
                yield* emit({ _tag: 'BackgroundChanged', tasks: [{ id: 'build', name: 'make' }] })
                yield* finish('For now.')
                wakeUp = Effect.gen(function* () {
                  yield* emit({ _tag: 'TurnStarted' })
                  if (then === 'limit') {
                    const limit = { period: '5 hours', model: null }
                    const obstacle = resetsAt && ({ _tag: 'Limit', limit, resetsAt: Date.parse(resetsAt) } as const)
                    const failure = { reason: 'You’ve hit your session limit.', ...(obstacle && { obstacle }) }
                    return yield* emit({ _tag: 'TurnEnded', failure })
                  }
                  if (then) {
                    writeFileSync(join(cwd, then), message)
                    const changes = [{ path: then, kind: 'add', diff: message }] as const
                    const item = {
                      id: id('later'),
                      status: 'completed',
                      content: { _tag: 'FileChange', changes },
                    } as const
                    yield* emit({ _tag: 'ItemUpdated', item })
                  }
                  yield* finish('Woke up.')
                })
                return
              }
              case 'remind': {
                if (!tools) return yield* finish('There are no tools.')
                const [, at, text] = /^remind (\S+) ?(.*)$/s.exec(message) ?? []
                const when = /^\d+$/.test(at ?? '') ? { minutes: Number(at) } : { at }
                const told = Effect.promise((signal) =>
                  callTool(tools, 'follow_up', { ...when, message: text }, signal).catch(String),
                )
                yield* Effect.forkIn(Effect.flatMap(told, finish), scope)
                return
              }
              case 'watch': {
                if (!tools) return yield* finish('There are no tools.')
                const [, when = '', script] = /^watch (\S+) (.*)$/s.exec(message) ?? []
                const often = /^\d+$/.test(when) ? { every: Number(when) } : { at: when }
                const told = Effect.promise((signal) =>
                  callTool(tools, 'keep_checking', { ...often, title: 'What is left', script }, signal).catch(String),
                )
                yield* Effect.forkIn(Effect.flatMap(told, finish), scope)
                return
              }
              case 'notice': {
                if (!tools) return yield* finish('There are no tools.')
                const [, title, text] = /^notice ([^:]+)(?:: (.*))?$/s.exec(message) ?? []
                const told = Effect.promise((signal) =>
                  callTool(tools, 'set_aside', { title, text }, signal).catch(String),
                )
                yield* Effect.forkIn(Effect.flatMap(told, finish), scope)
                return
              }
              // Writes files, shows examples of what that does, and then writes others.
              case 'example': {
                if (!tools) return yield* finish('There are no tools.')
                const name = 'before_and_now'
                const { examples, later = {}, says, since, write = {} } = JSON.parse(message.slice('example '.length))
                const writeAll = (files: Readonly<Record<string, string>>) => {
                  for (const [path, text] of Object.entries(files)) writeFileSync(join(cwd, path), text)
                }
                writeAll(write)
                const show = Effect.gen(function* () {
                  const output = yield* Effect.promise((signal) =>
                    callTool(tools, name, { examples, since }, signal).catch(String),
                  )
                  const input = JSON.stringify({ examples }, null, 2)
                  const content = { _tag: 'Tool', name: `${APP_SERVER} · ${name}`, input, output } as const
                  yield* emit({ _tag: 'ItemUpdated', item: { id: id('examples'), status: 'completed', content } })
                  writeAll(later)
                  yield* finish(says ?? output)
                })
                yield* Effect.forkIn(show, scope)
                return
              }
              case 'recall': {
                if (!tools) return yield* finish('There are no tools.')
                const name = 'earlier_chats'
                const ask = Effect.fnUntraced(function* (step: string, input: object) {
                  const output = yield* Effect.promise((signal) => callTool(tools, name, input, signal).catch(String))
                  const content = {
                    _tag: 'Tool',
                    name: `${APP_SERVER} · ${name}`,
                    input: JSON.stringify(input, null, 2),
                    output,
                  } as const
                  yield* emit({ _tag: 'ItemUpdated', item: { id: id(step), status: 'completed', content } })
                  return output
                })
                const recall = Effect.gen(function* () {
                  const found = yield* ask('search', { words: message.replace(/^recall /, '') })
                  const place = /place: (\S+)/.exec(found)?.[1]
                  yield* finish(place === undefined ? found : yield* ask('read', { place }))
                })
                yield* Effect.forkIn(recall, scope)
                return
              }
              case 'reviewed': {
                if (!tools) return yield* finish('There are no tools.')
                const step = (status: Item['status'], output = ''): ProviderEvent => ({
                  _tag: 'ItemUpdated',
                  item: {
                    id: id('review'),
                    status,
                    content: { _tag: 'Tool', name: `${APP_SERVER} · ${REVIEW_TOOL}`, input: '{}', output },
                  },
                })
                yield* emit(step('running'))
                const review = Effect.gen(function* () {
                  const output = yield* Effect.promise((signal) =>
                    callTool(tools, REVIEW_TOOL, {}, signal).catch(String),
                  )
                  yield* emit(step(output.startsWith('Error:') ? 'failed' : 'completed', output))
                  yield* finish(output)
                })
                resting = yield* Effect.forkIn(review, scope)
                return
              }
              case 'crash':
                yield* Queue.fail(events, new ProviderError({ message: 'The fake agent crashed.' }))
                return
              case 'limit': {
                const made = message.split(' ')[2]
                if (made) writeFileSync(join(cwd, made), message)
                const when = message.split(' ')[1]
                const seconds = Number(when)
                const resetsAt = when === undefined ? null : seconds ? Date.now() + seconds * 1000 : Date.parse(when)
                const obstacle = { _tag: 'Limit', limit: { period: '5 hours', model: null }, resetsAt } as const
                return yield* emit({
                  _tag: 'TurnEnded',
                  failure: { reason: 'You’ve hit your session limit.', obstacle },
                })
              }
              case 'nearly':
                used = Number(message.split(' ')[1] ?? 94)
                return yield* finish('Nearly used up')
              case 'busy':
                return yield* emit({
                  _tag: 'TurnEnded',
                  failure: { reason: 'API Error: 529 Overloaded.', obstacle: { _tag: 'Busy' } },
                })
              case 'offline':
                return yield* emit({
                  _tag: 'TurnEnded',
                  failure: { reason: 'API Error: Connection refused.', obstacle: { _tag: 'Offline' } },
                })
              case 'expired': {
                const reason = 'API Error: 401 The login has expired.'
                // Only Claude reads a new login while it runs.
                if (provider === 'codex') {
                  yield* Queue.fail(events, new ProviderError({ message: reason, isSignedOut: true }))
                  return
                }
                return yield* emit({ _tag: 'TurnEnded', failure: { reason, obstacle: { _tag: 'SignedOut' } } })
              }
              case 'retry':
                return yield* emit({ _tag: 'Retrying', retry: { _tag: 'Busy', attempt: 3, of: 10 } })
              case 'flow': {
                const own = id('workflow')
                const flow = (status: Item['status'], content: Partial<Workflow>): ProviderEvent => ({
                  _tag: 'ItemUpdated',
                  item: {
                    id: own,
                    status,
                    content: { _tag: 'Workflow', name: 'review-changes', phases: [], ...content },
                  },
                })
                const failed = [{ name: 'auth', why: 'The model refused' }]
                const review = { name: 'Review', failed, running: [], waiting: [], done: ['store'], stopped: [] }
                const verify = { ...review, name: 'Verify', failed: [], done: ['finding 1'] }
                const since = Date.now() - 3 * 60_000
                const running = [
                  { name: 'finding 2', since, now: 'git log -5' },
                  { name: 'finding 3', since: Date.now() },
                ]
                const phases = [review, { ...verify, running, waiting: ['finding 4'] }]
                yield* emit(flow('running', { task: 'flow', phases }))
                yield* emit({
                  _tag: 'ItemUpdated',
                  item: {
                    id: id('meanwhile'),
                    status: 'completed',
                    content: { _tag: 'AgentMessage', text: 'I wait.' },
                  },
                })
                const stopped = ['finding 2', 'finding 3', 'finding 4']
                endWorkflow = Effect.andThen(
                  emit(flow('interrupted', { phases: [review, { ...verify, stopped }] })),
                  finish('You stopped it.'),
                )
                return
              }
              case 'delegate': {
                const own = id('subagent')
                const at = (status: Item['status'], steps: ReadonlyArray<string>, result = ''): ProviderEvent => ({
                  _tag: 'ItemUpdated',
                  item: {
                    id: own,
                    status,
                    content: {
                      ...{ _tag: 'Subagent', name: 'Count the files', prompt: 'How many?', steps, result },
                      model: 'Haiku 5.5',
                      ...(status === 'running' && { task: 'helper', since: Date.now() - 125_000 }),
                    },
                  },
                })
                yield* emit(at('running', []), at('running', ['ls']), at('running', ['ls', 'wc -l files.txt']))
                if (message === 'delegate a long one') {
                  endSubagent = Effect.andThen(
                    emit(at('interrupted', ['ls', 'wc -l files.txt'])),
                    finish('I go on without it.'),
                  )
                  return
                }
                const done = emit(at('completed', ['ls', 'wc -l files.txt'], 'There are **3** files.'))
                yield* Effect.forkIn(Effect.delay(Effect.andThen(done, finish('Three.')), '3 seconds'), scope)
                return
              }
              case 'ask': {
                if (message.startsWith('ask aside')) {
                  const aside = (name: string, asks: ReadonlyArray<Question>) => {
                    const content = {
                      _tag: 'AgentMessage',
                      text: asks.map(({ text }) => text).join('\n'),
                      asks,
                    } as const
                    return emit({ _tag: 'ItemUpdated', item: { id: id(name), status: 'completed', content } })
                  }
                  if (message === 'ask aside twice' || message === 'ask aside later') {
                    isWaiting = true
                    const moment = message.endsWith(' twice') ? Effect.sleep('2 seconds') : untilGoOn
                    afterFirst = Effect.asVoid(
                      Effect.forkIn(Effect.andThen(moment, aside('second', QUESTIONS.slice(1))), scope),
                    )
                    yield* aside('aside', QUESTIONS.slice(0, 1))
                    return yield* emit({
                      _tag: 'ApprovalRequested',
                      approval: {
                        _tag: 'Action',
                        id: ApprovalId.make(`meanwhile-${turn}`),
                        title: 'Run this command?',
                        detail: 'make test',
                        reason: null,
                        options: ['accept', 'decline'],
                      },
                    })
                  }
                  yield* aside('aside', message.endsWith(' one') ? QUESTIONS.slice(0, 1) : QUESTIONS)
                  return yield* isWaiting ? Effect.void : finish('Answer when you like.')
                }
                const card = emit({
                  _tag: 'ApprovalRequested',
                  approval: {
                    _tag: 'Questions',
                    id: ApprovalId.make(`questions-${turn}`),
                    questions:
                      message === 'ask otherwise'
                        ? OTHER_QUESTIONS
                        : message === 'ask with previews'
                          ? [LAYOUTS]
                          : message === 'ask for a password'
                            ? [PASSWORD]
                            : QUESTIONS,
                    ...by,
                  },
                })
                if (message.startsWith('ask after '))
                  return yield* Effect.asVoid(
                    Effect.forkIn(Effect.delay(card, `${Number(message.slice(10))} minutes`), scope),
                  )
                return yield* card
              }
              case 'approve': {
                if (message === 'approve changes')
                  return yield* emit({
                    _tag: 'ApprovalRequested',
                    approval: {
                      _tag: 'Action',
                      id: ApprovalId.make(`changes-${turn}`),
                      title: 'Apply these file changes?',
                      detail: 'Allows writing to /etc',
                      changes: [
                        {
                          path: join(cwd, 'README.md'),
                          kind: 'update',
                          diff: '@@ -1 +1,2 @@\n-# Shop\n+# The shop\n+Open.\n',
                        },
                        { path: join(cwd, 'notes.md'), kind: 'add', diff: '- one\n- two\n' },
                        { path: join(cwd, 'empty.txt'), kind: 'add', diff: '' },
                      ],
                      reason: null,
                      options: ['accept', 'decline'],
                    },
                  })
                const line = message.startsWith('approve run ') ? message.slice(12) : 'make test'
                const rule = refusedBy(yield* neverRules, line)
                if (rule !== null) {
                  const content = { _tag: 'Command', command: line, output: refusal(rule, 'Your') } as const
                  yield* emit({ _tag: 'ItemUpdated', item: { id: id('command'), status: 'declined', content } })
                  return yield* finish('Something else then.')
                }
                if (message === 'approve another' || message === 'approve its network')
                  yield* emit({
                    _tag: 'ItemUpdated',
                    item: {
                      id: id('list'),
                      status: 'completed',
                      content: { _tag: 'Command', command: 'ls', output: 'README.md' },
                    },
                  })
                command = {
                  id: id('command'),
                  status: 'running',
                  content: {
                    _tag: 'Command',
                    command: line,
                    output: message === 'approve outside' ? 'Not permitted' : '',
                  },
                }
                yield* emit(
                  { _tag: 'ItemUpdated', item: command },
                  {
                    _tag: 'ApprovalRequested',
                    approval: {
                      _tag: 'Action',
                      id: ApprovalId.make(`approval-${turn}`),
                      // Those come while the command runs, so that nothing moves once they are answered.
                      ...(!/^approve (its network|both|twice)$/.test(message) && { item: command.id }),
                      title: 'Run this command?',
                      detail: line,
                      covers: 'exactly this command, in this folder',
                      reason: 'Needs network access',
                      says: 'Claude: Runs the tests',
                      ...by,
                      options: ['accept', 'acceptForSession', 'decline'],
                    },
                    command: { line, cwd: null },
                  },
                )
                const askMore = emit({
                  _tag: 'ApprovalRequested',
                  approval: {
                    _tag: 'Action',
                    id: ApprovalId.make(`second-${turn}`),
                    title: 'Run the second command?',
                    detail: 'git push --force',
                    reason: 'Needs network access',
                    options: ['accept', 'acceptForSession', 'decline'],
                  },
                })
                if (message === 'approve twice') afterFirst = askMore
                if (message === 'approve both') {
                  yield* askMore
                  afterFirst = Effect.void
                }
                return
              }
              case 'post': {
                const text = message.slice(5)
                const about = 'channel_id: C042ABCDE\nthread_ts: 1735.4\nconnector: slack'
                yield* emit({
                  _tag: 'ApprovalRequested',
                  approval: {
                    _tag: 'Action',
                    id: ApprovalId.make(`post-${turn}`),
                    title: 'Send this Slack message?',
                    detail: `${about}\n\n${text}`,
                    message: { about, text, canChange: true },
                    reason: null,
                    covers: 'slack · slack_send_message',
                    options: ['accept', 'acceptForSession', 'decline'],
                  },
                })
                return
              }
              case 'enter': {
                const [, path = '', made] = message.split(' ')
                yield* emit({ _tag: 'Moved', path })
                if (made) {
                  writeFileSync(join(path, made), message)
                  const content = { _tag: 'Command', command: `touch ${made}`, output: '' } as const
                  yield* emit({ _tag: 'ItemUpdated', item: { id: id('made'), status: 'completed', content } })
                }
                return yield* finish('Here I am.')
              }
              case 'report': {
                const report = (status: Item['status'], content: Item['content']) =>
                  emit({ _tag: 'ItemUpdated', item: { id: id('report'), status, content } })
                const input = message.slice(7)
                yield* report('running', { _tag: 'Tool', name: 'ReportFindings', input, output: '' })
                const findings = toFindings(JSON.parse(input)) ?? []
                yield* report('completed', { _tag: 'Findings', findings })
                return yield* finish('That is all.')
              }
              case 'elsewhere': {
                const [, path = '', name = 'made', then] = message.split(' ')
                for (const step of [1, 2, 3, 4, 5]) {
                  const content = { _tag: 'Command', command: `cd ${path} && touch ${name}`, output: '' } as const
                  const item = { id: id(`step-${step}`), content } as const
                  yield* emit({ _tag: 'ItemUpdated', item: { ...item, status: 'running' } })
                  // It began before what it wrote.
                  yield* Effect.sleep('10 millis')
                  writeFileSync(join(path, name), message)
                  yield* emit({ _tag: 'ItemUpdated', item: { ...item, status: 'completed' } })
                }
                if (then === 'serving') {
                  isServing = true
                  yield* emit({ _tag: 'BackgroundChanged', tasks: [{ id: 'dev', name: 'npm run dev' }] })
                }
                if (then === 'hold') yield* untilGoOn
                if (then === 'notice' && tools) {
                  const aside = { title: `See ${name}`, text: `${name}:1`, path: join(path, name) }
                  yield* Effect.promise((signal) => callTool(tools, 'set_aside', aside, signal))
                }
                return yield* finish('It is done there.')
              }
              case 'print': {
                const content = {
                  _tag: 'Command',
                  command: 'make -s all',
                  says: 'Make the report',
                  output: message.slice(6),
                } as const
                yield* emit({ _tag: 'ItemUpdated', item: { id: id('print'), status: 'completed', content } })
                return yield* finish('It ran.')
              }
              case 'aws': {
                const output = 'Error when retrieving token from sso: Token has expired and refresh failed'
                const content = { _tag: 'Command', command: message, output } as const
                yield* emit({ _tag: 'ItemUpdated', item: { id: id('aws'), status: 'failed', content } })
                if (message.endsWith(' &')) {
                  yield* emit({ _tag: 'BackgroundChanged', tasks: [{ id: 'build', name: 'make' }] })
                  wakeUp = Effect.andThen(emit({ _tag: 'TurnStarted' }), finish('Woke up.'))
                }
                return yield* finish('Could not check the backups: the AWS sign-in has expired.')
              }
              case 'grow': {
                const [, count = '', then] = message.split(' ')
                let own = id('grown')
                let text = ''
                const item = (status: Item['status']) =>
                  Effect.suspend(() =>
                    emit({
                      _tag: 'ItemUpdated',
                      item: { id: own, status, content: { _tag: 'AgentMessage', text } },
                    }),
                  )
                const write = (more: number) =>
                  Effect.repeat(
                    Effect.suspend(() => {
                      const part = `Part ${text.split('Part').length}.\n\n`
                      text += part
                      return emit({ _tag: 'ItemDelta', itemId: own, text: part })
                    }),
                    { times: more - 1, schedule: Schedule.spaced('10 millis') },
                  )
                const end = (failure: { readonly reason: string } | null = null) => emit({ _tag: 'TurnEnded', failure })
                const later: Readonly<Record<string, Effect.Effect<unknown>>> = {
                  end: end(),
                  fail: end({ reason: 'It broke.' }),
                  again: Effect.suspend(() => {
                    own = id('again')
                    text = ''
                    const all = [item('running'), write(Number(count)), item('completed'), end()]
                    return Effect.all(all, { discard: true })
                  }),
                  run: Effect.andThen(
                    emit({
                      _tag: 'ItemUpdated',
                      item: {
                        id: id('run'),
                        status: 'completed',
                        content: { _tag: 'Command', command: 'make test', output: 'ok' },
                      },
                    }),
                    Effect.andThen(untilGoOn, end()),
                  ),
                  ask: emit({
                    _tag: 'ApprovalRequested',
                    approval: {
                      _tag: 'Action',
                      id: ApprovalId.make(`grown-${turn}`),
                      title: 'Run this command?',
                      detail: 'make test',
                      reason: null,
                      options: ['accept', 'decline'],
                    },
                  }),
                }
                if (then === 'leave') {
                  yield* emit({ _tag: 'BackgroundChanged', tasks: [{ id: 'build', name: 'make' }] })
                  wakeUp = Effect.andThen(emit({ _tag: 'TurnStarted' }), finish('Woke up.'))
                }
                const next = then && later[then]
                const all = [
                  item('running'),
                  write(Number(count)),
                  ...(then === 'more' ? [untilGoOn, write(20)] : []),
                  item('completed'),
                  next ? Effect.andThen(untilGoOn, next) : end(),
                ]
                yield* Effect.forkIn(Effect.all(all, { discard: true }), scope)
                return
              }
              case 'guess': {
                const [, guess = '', how] = /^guess (.*?)( asks| writes)?$/.exec(message) ?? []
                if (how === ' writes') writeFileSync(join(cwd, 'guessed.txt'), guess)
                yield* finish(how === ' asks' ? 'Go on?\n<replies>Yes | No</replies>' : 'Done.')
                return yield* emit({ _tag: 'Guessed', text: guess })
              }
              case 'say':
                return yield* finish(message.slice(4))
              default: {
                const isFix = /^Fix what your changes broke\./m.test(message)
                const script = isFix ? 'on-fix.sh' : message.startsWith('The check passes now') ? 'on-gone.sh' : null
                if (script && existsSync(join(cwd, script))) execFileSync('/bin/sh', [script], { cwd })
                else if (isFix) appendFileSync(join(cwd, 'fixes.txt'), 'one\n')
                yield* finish(`${resume === null ? 'Echo' : 'Resumed echo'}: ${text}`)
              }
            }
          }),
        steer: (id, text) =>
          Effect.gen(function* () {
            if (!isWaiting) return yield* new ProviderError({ message: 'Not now.' })
            if (text.startsWith('unread')) return
            isWaiting = false
            yield* leaveRest
            yield* endRest
            endRest = Effect.void
            yield* emit({ _tag: 'Steered', id })
            yield* finish(`Echo: ${text}`)
          }),
        interrupt: Effect.andThen(leaveRest, Effect.asVoid(emit({ _tag: 'TurnEnded', failure: null }))),
        stopTask: (task) =>
          Effect.suspend(() => {
            if (task === 'flow') return endWorkflow
            if (task === 'helper') return endSubagent
            isServing = false
            return Effect.andThen(emit({ _tag: 'BackgroundChanged', tasks: [] }), wakeUp)
          }),
        askSide: (question, earlier) =>
          question.startsWith('What should I know about this run')
            ? Effect.suspend(() => {
                const file = join(cwd, 'left-out.txt')
                const [, later, text = 'Nothing.'] =
                  /^(later\n)?(.*)$/s.exec(existsSync(file) ? readFileSync(file, 'utf8') : 'Nothing.') ?? []
                return Effect.delay(Effect.succeed(text), later ? '30 seconds' : 0)
              })
            : question.endsWith('for ever')
              ? Effect.never
              : question.endsWith('in the file')
                ? new ProviderError({ message: `${PROVIDER_NAMES[provider]} needs a tool to answer that.` })
                : Effect.succeed(`Aside ${earlier.length + 1}: ${question}`),
        isNeeded: Effect.sync(() => isServing),
        respond: (_, decision) =>
          Effect.gen(function* () {
            if (afterFirst) {
              const next = afterFirst
              afterFirst = null
              yield* next
              return
            }
            if (command.content._tag === 'Command' && command.content.command === '')
              return yield* finish(`You said ${JSON.stringify(decision)}`)
            const asked = command.content._tag === 'Command' ? command.content.command : 'make test'
            const declined = decision === 'decline' || isRefusal(decision)
            yield* emit({
              _tag: 'ItemUpdated',
              item: {
                ...command,
                status: declined ? 'declined' : 'completed',
                content: { _tag: 'Command', command: asked, output: declined ? '' : 'ok' },
              },
            })
            yield* finish(isRefusal(decision) ? `You said no: ${decision.because}` : `You chose ${decision}`)
          }),
      } satisfies Session
    }),
})

const QUESTIONS: ReadonlyArray<Question> = [
  {
    id: 'db',
    text: 'Which database?',
    options: [
      { label: 'SQLite', description: 'One file, nothing to run.' },
      { label: 'Postgres', description: '' },
    ],
    many: false,
    open: true,
    secret: false,
  },
  {
    id: 'parts',
    text: 'Which parts first?',
    options: ['API', 'UI', 'Docs'].map((label) => ({ label, description: '' })),
    many: true,
    open: true,
    secret: false,
  },
]

/** A PNG of one pixel. */
const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

const LAYOUTS: Question = {
  id: 'layout',
  text: 'Which layout for packages/checkout/src/components/CustomerDeliveryAddressFormValidationMessages.test.tsx?',
  options: [
    { label: 'Beside', description: '', preview: `\`\`\`\n+${'-'.repeat(200)}+\n| list | page |\n\`\`\`` },
    { label: 'Below', description: 'One column', preview: `\u202e| list\n${'| page\n'.repeat(60)}` },
  ],
  many: false,
  open: true,
  secret: false,
}

const PASSWORD: Question = {
  id: 'password',
  text: 'Which password?',
  options: [],
  many: false,
  open: true,
  secret: true,
}

/** With the same ids, but other options. */
const OTHER_QUESTIONS = QUESTIONS.map((question) => ({
  ...question,
  options: [{ label: 'Redis with `AOF`', description: '' }],
}))

/** A bit of everything that a transcript can hold. The plan goes on where it was. */
const work = (id: (name: string) => ItemId) => {
  const item = (name: string, content: ItemContent, status: Item['status'] = 'completed'): ProviderEvent => ({
    _tag: 'ItemUpdated',
    item: { id: id(name), status, content },
  })
  // Once, as it has the time in it.
  const own = id('plan')
  const plan = (first: PlanStep['status'], second: PlanStep['status']): ProviderEvent => ({
    _tag: 'ItemUpdated',
    item: {
      id: own,
      status: 'running',
      content: {
        _tag: 'Plan',
        steps: [
          { text: 'Read the code', status: first },
          { text: 'Fix the price', status: second },
          { text: 'Run the tests', status: 'pending' },
        ],
      },
    },
  })
  const command = (command: string, output: string): ItemContent => ({ _tag: 'Command', command, output })
  return [
    plan('running', 'pending'),
    item('list', command('ls', 'README.md\nsrc')),
    item('read', { _tag: 'Tool', name: 'Read src/price.ts', input: '{}', output: 'the hidden needle' }),
    item('broken', command('make lint', 'No rule to make target, so it failed'), 'failed'),
    plan('completed', 'running'),
    item('edit', {
      _tag: 'FileChange',
      changes: [
        {
          path: 'src/price.ts',
          kind: 'update',
          diff: '@@ -1,3 +1,3 @@\n export const price = (cents: number) =>\n-  cents / 10\n+  cents / 100\n ',
        },
      ],
    }),
    item('test', command('make test', ''), 'running'),
  ]
}

const plain = { efforts: ['low', 'high'], defaultEffort: 'low', speeds: [], defaultSpeed: 'standard', ultracode: false }
const speeds = ['Standard', 'Fast', 'Ultrafast'].map((name) => ({ id: name.toLowerCase(), name }))
const opus = { ...plain, efforts: ['low', 'high', 'max'], ultracode: true }
const qwen = { ...plain, id: 'qwen3.8:27b', name: 'qwen3.8:27b', efforts: [], defaultEffort: null }
const CATALOGS: Record<Provider, Catalog> = {
  codex: {
    models: [
      { ...plain, id: 'sol', name: 'GPT-6-Sol', speeds: speeds.slice(0, 2) },
      {
        ...plain,
        id: 'sol-5',
        name: 'GPT-5.6-Sol',
        efforts: [...plain.efforts, 'persistent'],
        speeds,
        ultracode: true,
      },
    ],
    defaults: { ...UNSET, model: 'sol', effort: 'high' },
  },
  claude: {
    models: [
      { ...opus, id: 'opus', name: 'Opus 5.6' },
      { ...opus, id: 'opus-5-5', name: 'Opus 5.5' },
      { ...plain, id: 'haiku', name: 'Haiku 5.5', efforts: [], defaultEffort: null },
    ],
    defaults: { ...UNSET, model: 'opus', effort: 'low' },
  },
  local: {
    models: [qwen],
    defaults: { ...UNSET, model: 'qwen3.8:27b' },
  },
}
/** As an agent's MCP client does it. */
const SUMMARY = `1. Primary Request and Intent:
   Move the invoices to SQLite, without new dependencies.

2. Files and Code Sections:
   - \`src/invoices.ts\`: reads and writes them

7. Pending Tasks:
   - Tests for the import`

export const callTool = async (
  { token, url }: AppAccess,
  name: string,
  input: object,
  signal: AbortSignal,
): Promise<string> => {
  const params = { name, arguments: input }
  const response = await fetch(url, {
    method: 'POST',
    signal,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }),
  })
  const [, data = '{}'] = /^(?:data: )?(.*"result".*)$/m.exec(await response.text()) ?? []
  return JSON.parse(data).result.content[0].text
}

export const layer = Layer.succeed(Drivers, {
  codex: driver('codex'),
  claude: driver('claude'),
  local: driver('local'),
})
