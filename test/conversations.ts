import { randomUUID } from 'node:crypto'
import { appendFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Effect, Layer, Queue, Stream } from 'effect'
import {
  Drivers,
  type ProviderDriver,
  ProviderError,
  type ProviderEvent,
  type SessionConfig,
} from '../src/backend/Driver.ts'
import * as fakeDriver from '../src/backend/fakeDriver.ts'
import { afterLeaving, newsOf } from '../src/backend/Memory.ts'
import { ItemId, type Provider } from '../src/shared/domain.ts'
import { clearedBy, SUMMARISED } from '../src/shared/transcript.ts'
import { pretending } from './agents.ts'

interface Heard {
  readonly message: ItemId | undefined
  readonly text: string
  /** The project that the agent takes for its own from then on. */
  readonly place: string
}
interface Conversation {
  readonly id: string
  /** All that its agent has heard, by the message that it came with. A summary keeps all of it. */
  heard: ReadonlyArray<Heard>
  tokens: number
  /** The messages that were sent to this very one. */
  readonly sent: Array<string>
  readonly isCopy: boolean
}

/**
 * Agents that remember what each of their conversations was told, and a memory for each folder. `write a.txt` writes
 * that file, and `go /path` works in another repo.
 */
export const remembering = () => {
  const all = new Map<string, Conversation>()
  const deleted = new Set<string>()
  /** Summaries that nobody asked for, until a chat goes on from them. */
  const unused = new Set<string>()
  /** What an agent or the app did that must never be. */
  const wrong: Array<string> = []
  /** The names of the notes by project. */
  const notes = new Map<string, Array<string>>()
  /** Whether summaries take for ever, and whether no agent starts. */
  const is = { slow: false, down: false }
  let count = 0

  const notesOf = (cwd: string) => notes.get(cwd) ?? []
  const begin = (from: Partial<Conversation>, cwd: string, isCopy: boolean) => {
    const { heard = [{ message: undefined, text: notesOf(cwd).join('\n'), place: cwd }], tokens = 0 } = from
    const made: Conversation = { id: `${isCopy ? 'copy' : 'own'} ${++count}`, heard, tokens, sent: [], isCopy }
    all.set(made.id, made)
    return made
  }
  const find = (id: string) => {
    if (deleted.has(id)) wrong.push(`${id} was deleted, and is asked for`)
    return all.get(id)
  }

  const start = (provider: Provider) => (config: SessionConfig) =>
    Effect.gen(function* () {
      const { cwd, isFromElsewhere, resume } = config
      if (is.down) return yield* new ProviderError({ message: 'It did not start.' })
      const known = resume === null ? undefined : find(resume)
      unused.delete(resume ?? '')
      if (resume !== null && !known) return yield* new ProviderError({ message: 'It is gone.', isLost: true })
      const own = !known ? begin({}, cwd, false) : isFromElsewhere ? begin(known, cwd, true) : known
      const events = yield* Queue.make<ProviderEvent, ProviderError>()
      const say = (...said: ReadonlyArray<ProviderEvent>) => Effect.asVoid(Queue.offerAll(events, said))
      const item = (content: Extract<ProviderEvent, { _tag: 'ItemUpdated' }>['item']['content']): ProviderEvent => ({
        _tag: 'ItemUpdated',
        item: { id: ItemId.make(randomUUID()), status: 'completed', content },
      })
      const end = () => say(contextOf(own), { _tag: 'TurnEnded', failure: null })
      const sendTurn = Effect.fnUntraced(function* (
        text: string,
        _: unknown,
        told: ReadonlyArray<string>,
        __?: unknown,
        ___?: unknown,
        message?: ItemId,
      ) {
        const [word, what = ''] = text.split(' ')
        yield* say({ _tag: 'TurnStarted' })
        own.sent.push(text)
        const place =
          /belongs to the project in (\S+) now, no longer/.exec(told.join('\n'))?.[1] ?? own.heard.at(-1)?.place ?? cwd
        if (word === '/compact') {
          if (message === undefined && own.sent.length > 1) wrong.push(`${own.id} was summarised unasked`)
          if (message === undefined && is.slow) return
          own.heard = [{ message, text: [...own.heard.map(({ text }) => text), ...told].join('\n'), place }]
          own.tokens = 21_000
          if (message === undefined) unused.add(own.id)
          yield* say({ _tag: 'Notice', text: SUMMARISED.claude }, { _tag: 'StartedOver', readsMemory: true })
          return yield* end()
        }
        if (word === '/clear') {
          own.heard = [{ message, text: notesOf(cwd).join('\n'), place: cwd }]
          own.tokens = 0
          yield* say({ _tag: 'Notice', text: clearedBy(provider) }, { _tag: 'StartedOver', readsMemory: true })
          return yield* end()
        }
        own.heard = [...own.heard, { message, text: [...told, text].join('\n'), place }]
        own.tokens = own.tokens < 200_000 ? own.tokens + 120_000 : own.tokens
        if (word === 'write') appendFileSync(join(cwd, what), `${text}\n`)
        if (word === 'go') {
          for (let step = 0; step < 5; step++)
            yield* say(item({ _tag: 'Command', command: `cd ${what} && touch made`, output: '' }))
          writeFileSync(join(what, 'made'), text)
        }
        yield* say(item({ _tag: 'AgentMessage', text: 'Done.' }))
        yield* end()
      })
      return {
        providerThreadId: own.id,
        events: Stream.fromQueue(events),
        sendTurn,
        respond: () => Effect.void,
        interrupt: Effect.void,
        steer: () => new ProviderError({ message: 'Not now.' }),
        stopTask: () => Effect.void,
        askSide: () => Effect.succeed(''),
        isNeeded: Effect.succeed(false),
      }
    })

  const copyUpTo: ProviderDriver['copyUpTo'] = ({ message, providerThreadId }, cwd) =>
    Effect.suspend(() => {
      const from = find(providerThreadId)
      const at = from?.heard.findIndex((one) => one.message === message) ?? -1
      if (!from || at < 1) return new ProviderError({ message: 'It has no such message.' })
      return Effect.succeed(begin({ ...from, heard: from.heard.slice(0, at) }, cwd, true).id)
    })
  const forget = (id: string) =>
    Effect.sync(() => {
      const one = find(id)
      if (!one?.isCopy || one.sent.some((text) => text !== '/compact')) wrong.push(`${id} is deleted`)
      deleted.add(id)
      unused.delete(id)
    })
  const usage = () =>
    Effect.succeed({ limits: [{ period: 'Week', model: null, percent: 9, resetsAt: null }], allowed: true })

  const agents = (dir: string) =>
    pretending(
      dir,
      Layer.effect(
        Drivers,
        Effect.map(Drivers, ({ claude, codex, local }) => ({
          claude: { ...claude, copyUpTo, forget, start: start('claude'), usage },
          codex: { ...codex, copyUpTo, start: start('codex'), usage },
          local,
        })),
      ).pipe(Layer.provide(fakeDriver.layer)),
      {
        check: (cwd, seen) =>
          Effect.sync(() => {
            const names = notesOf(cwd)
            const now = {
              ...Object.fromEntries(names.map((name) => [name, 1])),
              ...(names.length > 0 && { 'MEMORY.md': names.join('\n') }),
            }
            return { dir: `${cwd}/memory`, seen: now, news: newsOf(cwd, `${cwd}/memory`, seen, now) }
          }),
        leave: (cwd) => Effect.succeed((seen) => afterLeaving(seen, { folder: cwd, memory: `${cwd}/memory` })),
        move: () => Effect.void,
        dirOf: (cwd) => Effect.succeed(`${cwd}/memory`),
        useClaudes: () => Effect.void,
      },
    )
  const note = (cwd: string, name: string) => notes.set(cwd, [...notesOf(cwd), name])
  const textOf = (id: string) => (all.get(id)?.heard ?? []).map(({ text }) => text).join('\n')
  const placeOf = (id: string | null) => all.get(id ?? '')?.heard.at(-1)?.place
  return { agents, all, deleted, is, note, notesOf, placeOf, textOf, unused, wrong }
}

const contextOf = ({ tokens }: Conversation): ProviderEvent => ({
  _tag: 'ContextUsed',
  context: { used: tokens, size: 1_000_000 },
})
