import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, it } from '@effect/vitest'
import { Context, Deferred, Effect, Exit, Fiber, Layer, Logger, Queue, Scope, Stream } from 'effect'
import { Accounts } from '../src/backend/Accounts.ts'
import { Drivers, type ProviderDriver, ProviderError, type ProviderEvent } from '../src/backend/Driver.ts'
import { Exec } from '../src/backend/Exec.ts'
import { Images } from '../src/backend/Images.ts'
import { Memory } from '../src/backend/Memory.ts'
import { Store } from '../src/backend/Store.ts'
import { Threads } from '../src/backend/Threads.ts'
import {
  AccountId,
  type Item,
  ItemId,
  isActive,
  type QueuedId,
  type Thread,
  type ThreadId,
  UNSET,
} from '../src/shared/domain.ts'
import { unsentIn } from '../src/shared/limits.ts'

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

/** What an agent remembers: what it was told, got and said, and before which message of the chat. */
interface Conversation {
  readonly id: string
  readonly log: Array<{ readonly text: string; readonly before?: ItemId | undefined }>
}
interface Agent {
  readonly chat: ThreadId
  readonly conversation: Conversation
  readonly events: Queue.Queue<ProviderEvent, ProviderError>
  /** `taken` until it begins with a message. */
  is: 'idle' | 'taken' | 'working' | 'gone'
  turn: { readonly text: string; readonly told: ReadonlyArray<string>; readonly id: ItemId | undefined } | null
  handed: Array<{ readonly id: QueuedId; readonly text: string }>
}
/** One that the user sent. `sent` tells how, for the order: those that wait for the user have none. */
interface Sent {
  readonly word: string
  readonly chat: ThreadId
  sent: 'now' | 'after' | null
  isTakenBack: boolean
  got: number
}

const wordsIn = (text: string) => text.match(/\b[mr]\d+_/g) ?? []
const textOf = ({ content }: Item) =>
  content._tag === 'UserMessage' || content._tag === 'AgentMessage' ? content.text : ''

const play = Effect.fnUntraced(
  function* (seed: number, steps: Array<string>) {
    const roll = dice(seed)
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'random-')))
    yield* Effect.addFinalizer(() => Effect.sync(() => rmSync(dir, { recursive: true, force: true })))
    const conversations = new Map<string, Conversation>()
    const authors = new Map<string, string>()
    const wrong: Array<string> = []
    const messages: Array<Sent> = []
    const stopped = new Set<ThreadId>()
    let agents: Array<Agent> = []
    /** A message that an agent is slow to take. */
    let slow: { readonly agent: Agent; readonly done: Deferred.Deferred<void, ProviderError> } | null = null
    let next: 'slow' | 'refused' | null = null
    let count = 0

    // A copy may send again what failed in the first, so each chat counts its own.
    const got = (chat: ThreadId, text: string) => {
      for (const message of messages) if (message.chat === chat && text.includes(message.word)) message.got++
    }
    const begin = Effect.fnUntraced(function* (agent: Agent) {
      const { turn } = agent
      if (!turn) return
      const { items } = yield* look(agent.chat)
      const told = turn.told.join('\n')
      for (const [, name, word = ''] of told.matchAll(/^(Codex|Claude|Agent): (r\d+_)/gm))
        if (name !== 'Agent' && authors.get(word) !== name) wrong.push(`${word} is said to be ${name}’s`)
      agent.conversation.log.push({ text: `${told}\n${turn.text}`, before: turn.id })
      got(agent.chat, turn.text)
      const known = agent.conversation.log.map(({ text }) => text).join('\n')
      const earlier = items.slice(
        0,
        items.findIndex(({ id }) => id === turn.id),
      )
      for (const word of earlier.flatMap((item) => wordsIn(textOf(item))))
        if (!known.includes(word)) wrong.push(`${word} is unknown to the agent`)
      agent.is = 'working'
      agent.turn = null
      yield* Queue.offer(agent.events, { _tag: 'TurnStarted' })
    })

    const driver = (name: 'Codex' | 'Claude') =>
      ({
        status: () => Effect.succeed({ _tag: 'SignedIn', as: 'me' }),
        skills: () => Effect.succeed([]),
        usage: () => Effect.succeed({ limits: [], allowed: true }),
        copyUpTo: ({ message, providerThreadId }) =>
          Effect.suspend(() => {
            const log = conversations.get(providerThreadId)?.log ?? []
            const at = log.findIndex(({ before }) => before === message)
            if (at < 1) return new ProviderError({ message: 'nothing before it' })
            const copy = { id: `${name} ${++count}`, log: log.slice(0, at) }
            conversations.set(copy.id, copy)
            return Effect.succeed(copy.id)
          }),
        start: ({ resume, tools: _, title }) =>
          Effect.gen(function* () {
            const conversation = conversations.get(resume ?? '') ?? { id: `${name} ${++count}`, log: [] }
            conversations.set(conversation.id, conversation)
            const events = yield* Queue.make<ProviderEvent, ProviderError>()
            const chat = starting(title)
            const agent: Agent = { chat, conversation, events, is: 'idle', turn: null, handed: [] }
            agents.push(agent)
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                agent.is = 'gone'
              }),
            )
            return {
              providerThreadId: conversation.id,
              events: Stream.fromQueue(events),
              sendTurn: (text, _settings, told, _images, _planning, id) =>
                Effect.gen(function* () {
                  if (agent.is === 'gone') return yield* new ProviderError({ message: 'gone' })
                  if (agent.is !== 'idle') wrong.push(`${text} is sent to an agent that is ${agent.is}`)
                  if (stopped.has(chat)) wrong.push(`${text} is sent after Stop`)
                  const how = next
                  next = null
                  if (how === 'refused') return yield* new ProviderError({ message: 'refused' })
                  if (how === 'slow') {
                    const wait = { agent, done: yield* Deferred.make<void, ProviderError>() }
                    slow = wait
                    yield* Effect.ensuring(
                      Deferred.await(wait.done),
                      Effect.sync(() => {
                        if (slow === wait) slow = null
                      }),
                    )
                  }
                  agent.turn = { text, told, id }
                  agent.is = 'taken'
                }),
              steer: (id, text) =>
                Effect.suspend(() => {
                  if (agent.is !== 'working') return new ProviderError({ message: 'not now' })
                  agent.handed.push({ id, text })
                  return Effect.void
                }),
              interrupt: Effect.void,
              stopTask: () => Effect.void,
              askSide: () => Effect.succeed(''),
              isNeeded: Effect.succeed(false),
              respond: () => Effect.void,
            }
          }),
      }) as Partial<ProviderDriver> as ProviderDriver

    const launch = Effect.gen(function* () {
      const scope = yield* Scope.make()
      const context = yield* Layer.buildWithScope(
        Layer.fresh(
          Threads.layer.pipe(
            Layer.provideMerge(Accounts.layer(join(dir, 'accounts'))),
            Layer.provide(
              Layer.succeed(Drivers, { codex: driver('Codex'), claude: driver('Claude'), local: driver('Codex') }),
            ),
            Layer.provide(
              Layer.succeed(Memory, {
                check: () => Effect.succeed({ dir: '/memory', seen: {}, news: null }),
                leave: () => Effect.succeed((seen) => seen),
                move: () => Effect.void,
                dirOf: () => Effect.succeed('/memory'),
                useClaudes: () => Effect.void,
              }),
            ),
            // No git: there is no undo here, which the chat says.
            Layer.provide(
              Layer.succeed(Exec, { run: () => Effect.succeed({ code: 128, stdout: '', stderr: '' }) } as never),
            ),
            Layer.provide(Images.layer(join(dir, 'images'))),
            Layer.provide(Store.layer(join(dir, 'data.db'))),
          ),
        ),
        scope,
      )
      return { threads: Context.get(context, Threads), quit: Scope.close(scope, Exit.void) }
    })
    let app = yield* launch
    yield* Effect.addFinalizer(() => app.quit)
    const chats: Array<ThreadId> = []
    const look = Effect.fnUntraced(function* (id: ThreadId) {
      const thread = yield* app.threads.findThread(id)
      const [first] = yield* Stream.runCollect(Stream.take(app.threads.watch(id), 1))
      return { thread, items: first?._tag === 'Snapshot' ? first.items : [] }
    }, Effect.orDie)
    /** A chat is named after itself, as an agent isn't told for which it starts. */
    const starting = (title: string) => chats[Number(title)] ?? assert.fail(`no chat ${title}`)

    /** What doesn't hold now. */
    const broken = Effect.gen(function* () {
      const out = [...wrong]
      for (const chat of chats) {
        const { items, thread } = yield* look(chat)
        const here = agents.filter((agent) => agent.chat === chat && agent.is !== 'gone')
        const busy = here.find(({ is }) => is !== 'idle')
        const isTaking = slow !== null && here.includes(slow.agent)
        if (here.length > 1) out.push('two agents in a chat')
        if (isActive(thread.state) !== (busy !== undefined || isTaking))
          out.push(`the chat is ${thread.state._tag}, its agent ${isTaking ? 'slow' : (busy?.is ?? 'idle')}`)
        const mine = messages.filter((message) => message.chat === chat)
        for (const { got, isTakenBack, word } of mine) {
          const queued = thread.queue.filter(({ text }) => text.includes(word)).length
          const last = items.findLast((item) => item.content._tag === 'UserMessage' && textOf(item).includes(word))
          if (queued + (last ? 1 : 0) !== (isTakenBack ? 0 : 1))
            out.push(`${word} is in ${queued} + ${last ? 1 : 0} places`)
          if (got > 1) out.push(`${word} reached an agent twice`)
          if (last && (last.status === 'completed') !== (got === 1))
            out.push(`${word} is ${last.status}, received ${got}`)
          if (last?.status === 'running' && !busy && !isTaking) out.push(`${word} is on its way to nobody`)
        }
        for (const how of ['now', 'after']) {
          const order = mine.filter(({ sent }) => sent === how).map(({ word }) => word)
          for (const texts of [thread.queue.map(({ text }) => text), items.map(textOf)]) {
            const found = [...new Set(texts.flatMap(wordsIn))].filter((word) => order.includes(word))
            const right = order.filter((word) => found.includes(word))
            if (found.join() !== right.join()) out.push(`${found} went for ${right}`)
          }
        }
      }
      return out
    })
    /** Whatever a step led to is done when all holds. */
    const settle = Effect.gen(function* () {
      const until = Date.now() + 10_000
      for (let before = ''; ; ) {
        const out = yield* broken
        // Twice the same, or the next step would depend on how fast the Mac is.
        const now = JSON.stringify([yield* Effect.forEach(chats, look), agents.map(({ is, handed }) => [is, handed])])
        if (out.length === 0 && now === before) return
        before = now
        if (wrong.length > 0 || Date.now() > until)
          return assert.fail(`${seed}: ${steps.join(', ')}\n${out.join('\n')}`)
        yield* Effect.sleep('2 millis')
      }
    })

    const project = yield* app.threads.addProject(dir)
    const call = (id: ThreadId) => app.threads.renameThread(id, `${chats.push(id) - 1}`)
    yield* call((yield* app.threads.createThread(project.id)).id)
    yield* settle

    const restart = Effect.gen(function* () {
      const before = yield* Effect.forEach(chats, look)
      yield* app.quit
      agents = []
      slow = null
      next = null
      app = yield* launch
      for (const message of messages) message.sent = null
      const part = ({ account, archived, queue, title }: Thread) =>
        JSON.stringify([account, archived, title, queue.map(({ text }) => text)])
      for (const { items, thread } of before) {
        const now = yield* look(thread.id)
        if (part(thread) !== part(now.thread)) wrong.push('a restart changed the chat')
        if (items.some(({ id }) => !now.items.some((item) => item.id === id))) wrong.push('a restart lost something')
        if (!isActive(thread.state)) continue
        stopped.add(thread.id)
        if (now.thread.state._tag !== 'Failed') wrong.push(`what a quit cut off is ${now.thread.state._tag}`)
      }
    })

    const step = Effect.fnUntraced(function* () {
      const at = roll(chats.length)
      const chat = starting(`${at}`)
      const { items, thread } = yield* look(chat)
      const { threads } = app
      const active = isActive(thread.state)
      const agent = agents.find((agent) => agent.chat === chat && agent.is !== 'gone')
      const waiting = thread.queue.at(-1)
      const asked = items.filter(({ content }) => content._tag === 'UserMessage' && !content.during)
      /** How likely each is that can be done now. */
      const odds = {
        send: 4,
        'send now': active ? 6 : 0,
        stop: active ? 2 : 0,
        'send queued': !active && waiting ? 3 : 0,
        again: !active && unsentIn(items) ? 4 : 0,
        switch: active ? 0 : 2,
        fork: asked.length > 0 && chats.length < 3 ? 1 : 0,
        'take back': waiting && !thread.handed.includes(waiting.id) ? 1 : 0,
        archive: 1,
        restart: 1,
        'next is slow': next || slow ? 0 : 2,
        'next is refused': next ? 0 : 1,
        take: slow?.agent.is === 'idle' ? 6 : 0,
        refuse: slow ? 4 : 0,
        begin: agent?.is === 'taken' ? 14 : 0,
        read: agent?.handed.length ? 6 : 0,
        say: agent?.is === 'working' ? 4 : 0,
        end: agent?.is === 'working' ? 8 : 0,
        fail: agent?.is === 'working' ? 2 : 0,
        die: agent ? 2 : 0,
        'send and die': agent && !active ? 2 : 0,
      }
      const all = Object.entries(odds).flatMap(([name, times]) => Array<string>(times).fill(name))
      const name = all[roll(all.length)] as keyof typeof odds
      steps.push(`${at} ${name}`)

      const send = (how: 'now' | 'after') => {
        const word = `m${++count}_`
        messages.push({ word, chat, sent: active ? how : null, isTakenBack: false, got: 0 })
        if (!active || how === 'now') stopped.delete(chat)
        return threads.queueMessage(chat, { text: `${word} do`, images: [] }, how === 'now' ? 'now' : 'afterTurn')
      }
      if (name === 'send') return yield* send('after')
      if (name === 'send now') return yield* send('now')
      if (name === 'restart') return yield* restart
      if (name === 'next is slow' || name === 'next is refused') {
        next = name === 'next is slow' ? 'slow' : 'refused'
        return
      }
      if (name === 'take') return yield* Deferred.succeed(slow?.done as never, undefined)
      if (name === 'refuse') return yield* Deferred.fail(slow?.done as never, new ProviderError({ message: 'late' }))
      if (name === 'switch')
        return yield* threads.configureThread(
          chat,
          AccountId.make(thread.account === 'codex' ? 'claude' : 'codex'),
          UNSET,
        )
      if (name === 'fork')
        return yield* call((yield* threads.forkThread(chat, asked[roll(asked.length)]?.id as ItemId)).id)
      if (name === 'stop') {
        stopped.add(chat)
        return yield* threads.interrupt(chat)
      }
      if (name === 'archive') {
        if (active) stopped.add(chat)
        yield* threads.archive(chat, true)
        return yield* threads.archive(chat, false)
      }
      if (name === 'send queued' || name === 'again') {
        stopped.delete(chat)
        return yield* name === 'again' ? threads.sendAgain(chat) : threads.sendQueued(chat)
      }
      if (name === 'take back') {
        for (const message of messages) if (waiting?.text.includes(message.word)) message.isTakenBack = true
        return yield* threads.unqueueMessage(chat, waiting?.id as QueuedId)
      }

      if (!agent) return
      const { conversation, events } = agent
      if (name === 'begin') return yield* begin(agent)
      if (name === 'read') {
        const { id, text } = agent.handed.shift() ?? assert.fail()
        conversation.log.push({ text })
        got(chat, text)
        return yield* Queue.offer(events, { _tag: 'Steered', id })
      }
      if (name === 'say') {
        const text = `r${++count}_`
        authors.set(text, thread.provider === 'claude' ? 'Claude' : 'Codex')
        conversation.log.push({ text })
        const item: Item = { id: ItemId.make(text), status: 'completed', content: { _tag: 'AgentMessage', text } }
        return yield* Queue.offer(events, { _tag: 'ItemUpdated', item })
      }
      if (name === 'end' || name === 'fail') {
        agent.is = 'idle'
        agent.handed = []
        return yield* Queue.offer(events, { _tag: 'TurnEnded', failure: name === 'end' ? null : { reason: 'broke' } })
      }
      // Somewhere in the start of the turn.
      const sent = name === 'send and die' ? yield* Effect.forkChild(send('after')) : null
      for (let turns = sent ? roll(40) : 0; turns > 0; turns--) yield* Effect.yieldNow
      agent.is = 'gone'
      agent.turn = null
      yield* Queue.fail(events, new ProviderError({ message: 'died' }))
      if (sent) yield* Fiber.join(sent)
    })
    for (let at = 0; at < 60; at++) {
      yield* step()
      yield* settle
    }
  },
  Effect.scoped,
  Effect.provide(Logger.layer([])),
)

it.live.each([1, 2, 3, 4, 5, 6, 7, 8])('keeps every message and tells the truth, whatever happens: %s', (seed) =>
  play(seed, []),
)
