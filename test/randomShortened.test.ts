import { setTimeout } from 'node:timers/promises'
import { assert, it } from '@effect/vitest'
import { Context, Effect, Logger } from 'effect'
import { TestClock } from 'effect/testing'
import { Accounts } from '../src/backend/Accounts.ts'
import { conversationsOf } from '../src/backend/keepConversations.ts'
import { AccountId, type Item, type ItemId, isActive, type ThreadId, UNSET } from '../src/shared/domain.ts'
import { isCleared, restoredText } from '../src/shared/transcript.ts'
import { setupWith } from './careSetup.ts'
import { remembering } from './conversations.ts'
import { otherRepo } from './otherRepo.ts'

/** Before the real time, as a chat only goes where a file is newer than its steps. */
const START = new Date(2026, 10, 2, 9, 0).getTime()
const STEPS = 30

/** The same numbers for the same seed. */
const dice = (seed: number) => {
  let a = seed
  return (below: number) => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) % below
  }
}
const WHAT = [
  ...['say', 'say', 'say', 'say', 'nearly an hour', 'hours', 'over an hour', 'over an hour', 'over an hour'],
  ...['minutes', 'whole', 'whole', 'whole', 'write', 'undo', 'undo', 'go', 'move', 'move', 'clear', 'compact'],
  ...[
    'model',
    'account',
    'account',
    'note',
    'note',
    'fork',
    'fork',
    'merge',
    'restart',
    'switch',
    'slow',
    'down',
    'chat',
  ],
] as const

const play = Effect.fnUntraced(
  function* (seed: number) {
    const roll = dice(seed)
    const pick = <A>(all: ReadonlyArray<A>) => all[roll(all.length)]
    yield* TestClock.setTime(START)
    const agents = remembering()
    const { folder, launch } = yield* setupWith(agents.agents)
    const other = yield* otherRepo(folder)
    let app = yield* launch
    yield* Effect.addFinalizer(() => app.quit)
    yield* app.preferences.set({ shortening: { on: true } })
    const work = yield* Context.get(app.context, Accounts).add('claude')
    const [claude, codex] = [AccountId.make('claude'), AccountId.make('codex')]

    const steps: Array<string> = []
    const chats: Array<ThreadId> = []
    const merged: Array<ThreadId> = []
    /** By the fork: the chat, and the last item that both have. */
    const forks = new Map<ThreadId, { readonly main: ThreadId; readonly upTo: ItemId }>()
    let [words, isOn] = [0, true]

    const rowOf = (id: ThreadId) => Effect.map(app.store.thread(id), (row) => row ?? assert.fail('no such chat'))
    const fail = (why: string) => assert.fail(`${seed}: ${steps.join(', ')}\n${why}`)
    /** Nothing works, also not on a summary, unless that takes for ever. */
    const quiet = Effect.gen(function* () {
      for (let [same, before] = [0, '']; same < 3; ) {
        yield* Effect.promise(() => setTimeout(8))
        const threads = yield* Effect.forEach(chats, (id) => app.threads.findThread(id))
        const rows = yield* Effect.forEach(chats, rowOf)
        const now = JSON.stringify([rows, [...agents.all.values()].map(({ sent }) => sent.length)])
        same = now === before && !threads.some(({ state }) => isActive(state)) ? same + 1 : 0
        before = now
      }
    })
    const pass = (minutes: number) =>
      Effect.gen(function* () {
        yield* TestClock.adjust(`${minutes - 1} minutes`)
        yield* quiet
        yield* TestClock.adjust('1 minute')
        yield* quiet
      })

    const holds = Effect.gen(function* () {
      const rows = yield* Effect.forEach([...chats, ...merged], rowOf)
      // From then on it is the chat's own, also when that never got a message to it.
      for (const { providerThreadId } of rows) agents.unused.delete(providerThreadId ?? '')
      const kept = rows.flatMap(conversationsOf).map(({ id }) => id)
      for (const id of kept) if (agents.deleted.has(id)) fail(`a chat still has ${id}, which was deleted`)
      for (const id of agents.unused) if (!kept.includes(id)) fail(`${id} is a summary for nobody`)
      if (agents.wrong.length > 0) fail(agents.wrong.join('\n'))
    })
    /** The agent of a chat, right after a message, knows all that the user sees. */
    const knows = Effect.fnUntraced(function* (id: ThreadId, text: string) {
      const items: ReadonlyArray<Item> = yield* app.itemsOf(id)
      const { projectId, providerThreadId } = yield* rowOf(id)
      const cwd = yield* app.threads.folderOf({ projectId, threadId: id })
      const got = [...agents.all.values()].filter(({ sent }) => sent.includes(text))
      if (got.length !== 1 || got[0]?.id !== providerThreadId)
        fail(`“${text}” went to ${got.map(({ id }) => id).join(' and ') || 'nobody'}, not to ${providerThreadId}`)
      const heard = agents.textOf(providerThreadId ?? '')
      const said = items.slice(items.findLastIndex(isCleared) + 1).flatMap(({ content }) => {
        if (content._tag === 'UserMessage') return content.text.startsWith('/') ? [] : [content.text]
        return content._tag === 'FilesRestored' ? [restoredText(content)] : []
      })
      for (const one of [...said, ...agents.notesOf(cwd)])
        if (!heard.includes(one)) fail(`${providerThreadId} doesn’t know: ${one}`)
      const place = agents.placeOf(providerThreadId)
      if (place !== cwd) fail(`${providerThreadId} takes ${place} for its project, not ${cwd}`)
    })
    const send = Effect.fnUntraced(function* (id: ThreadId, text: string) {
      yield* app.threads.sendTurn(id, text)
      yield* quiet
      const { state } = yield* app.threads.findThread(id)
      if (state._tag !== 'Idle') fail(`the chat is ${JSON.stringify(state)}`)
    })
    const say = Effect.fnUntraced(function* (id: ThreadId, text: string) {
      yield* send(id, text)
      yield* knows(id, text)
    })
    const begin = Effect.gen(function* () {
      const id = yield* app.newThread
      yield* app.threads.configureThread(id, claude, UNSET)
      chats.push(id)
      for (let turn = 0; turn < 2; turn++) yield* say(id, `say word${++words}.`)
    })
    /** Whatever the app refuses, as it can't be done now, does no harm. */
    const step: (what: (typeof WHAT)[number]) => Effect.Effect<unknown, unknown> = Effect.fnUntraced(function* (what) {
      const id = pick(chats) ?? fail('no chat')
      const thread = yield* app.threads.findThread(id)
      const items = yield* app.itemsOf(id)
      steps.push(`${what} ${chats.indexOf(id)}`)
      switch (what) {
        case 'say':
          return yield* say(id, `say word${++words}.`)
        case 'nearly an hour':
          return yield* pass(52)
        case 'over an hour': {
          yield* pass(52)
          // The copy is there now, and anything can come first.
          const next = pick(WHAT) ?? 'say'
          if (next !== what) yield* step(next)
          return yield* pass(12 + roll(60))
        }
        case 'minutes':
          return yield* pass(2 + roll(9))
        case 'hours':
          return yield* pass(60 + roll(90))
        case 'whole': {
          const whole = pick(thread.wholes ?? [])
          return whole && (yield* Effect.ignore(app.threads.takeWhole(id, whole.item)))
        }
        case 'write':
          return yield* say(id, `write file${++words}.txt`)
        case 'undo': {
          const message = pick(items.filter(({ content }) => content._tag === 'UserMessage'))
          if (!message) return
          return yield* Effect.ignore(
            Effect.flatMap(app.threads.previewRestore(id, message.id), ({ changes }) =>
              app.threads.restoreFiles(id, message.id, changes),
            ),
          )
        }
        case 'go': {
          const cwd = yield* app.threads.folderOf({ projectId: thread.projectId, threadId: id })
          return yield* say(id, `go ${cwd === folder ? other : folder} word${++words}.`)
        }
        case 'move': {
          if (thread.moveLine) steps.push(thread.moveLine._tag)
          return yield* Effect.ignore(app.threads.answerMove(id, thread.moveLine?._tag === 'Asks' ? 'go' : 'back'))
        }
        case 'clear':
          return yield* send(id, '/clear')
        case 'compact':
          return yield* send(id, '/compact')
        case 'model':
          return yield* app.threads.configureThread(id, thread.account, {
            ...UNSET,
            model: pick(['opus', 'haiku']) ?? null,
          })
        case 'account':
          return yield* app.threads.configureThread(id, pick([claude, claude, codex, work.id]) ?? claude, UNSET)
        case 'note':
          return agents.note(pick([folder, other]) ?? folder, `note${++words}.md`)
        case 'fork': {
          const at =
            roll(2) === 0 ? null : (pick(items.filter(({ content }) => content._tag === 'UserMessage'))?.id ?? null)
          const upTo = at === null ? items.at(-1)?.id : items[items.findIndex((item) => item.id === at) - 1]?.id
          if (!upTo) return
          const fork = yield* app.threads.forkThread(id, at)
          const own = (yield* app.itemsOf(fork.id)).at(-1)?.id ?? upTo
          forks.set(fork.id, { main: id, upTo: own })
          return chats.push(fork.id)
        }
        case 'merge': {
          const fork = forks.get(id)
          if (!fork || !chats.includes(fork.main)) return
          forks.delete(id)
          yield* app.threads.mergeFork({ id, upTo: fork.upTo, model: 'Opus' }, fork.main, (save) => save)
          yield* app.threads.archive(id, true)
          return merged.push(...chats.splice(chats.indexOf(id), 1))
        }
        case 'restart':
          yield* app.quit
          yield* TestClock.adjust(`${roll(90)} minutes`)
          app = yield* launch
          return
        case 'switch':
          isOn = !isOn
          return yield* app.preferences.set({ shortening: { on: isOn } })
        case 'slow':
          agents.is.slow = !agents.is.slow
          return
        case 'down':
          // An agent that already runs still gets it.
          agents.is.down = true
          yield* app.threads.sendTurn(id, `say word${++words}.`)
          yield* quiet
          agents.is.down = false
          return
        case 'chat':
          return chats.length < 3 ? yield* begin : undefined
      }
    })
    yield* begin
    for (let at = 0; at < STEPS; at++) {
      yield* step(pick(WHAT) ?? 'say')
      yield* quiet
      yield* holds
    }
    // Whatever each has yet to hear comes with one more message.
    for (const id of chats) yield* say(id, `say word${++words}.`)
    yield* holds
  },
  Effect.scoped,
  Effect.provide(Logger.layer([])),
)

// Among them two that found something: a chat that moved while a summary waited, and a summary that nobody deleted.
it.effect.each([1, 2, 3153, 10194])(
  'loses nothing between a long chat and its summary, whatever happens: %s',
  play,
  120_000,
)
