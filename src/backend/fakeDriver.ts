import { existsSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Effect, Layer, Queue, Stream } from 'effect'
import { ApprovalId, type Catalog, type Item, ItemId, PROVIDER_NAMES, type Provider, UNSET } from '../shared/domain.ts'
import { Drivers, type Home, type ProviderDriver, ProviderError, type ProviderEvent, type Session } from './Driver.ts'

/**
 * Stands in for a real agent in UI and thread tests. Every reply echoes the message; the first word picks extras:
 * `approve` asks before running a command, `wait` runs until interrupted, `slow` takes a second, `crash` kills the provider, `settings` shows
 * what the message was sent with, `write name` writes itself to a file. Every reply fills a fifth of the context. An added account signs in with the code `ok`.
 */
const HOUR = 3_600_000
/** Each one adds a percent to the usage. */
let turns = 0
const loginOf = (home: string) => join(home, 'login')
const isSignedIn = (home: Home) => home === null || home.endsWith('local') || existsSync(loginOf(home))
const driver = (provider: Provider): ProviderDriver => ({
  status: (home) =>
    Effect.sync(() =>
      isSignedIn(home)
        ? {
            _tag: 'SignedIn',
            as: provider === 'local' ? 'Ollama: qwen3.8:27b' : home === null ? 'me@home.example' : 'me@work.example',
          }
        : { _tag: 'SignedOut' },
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
      ? Effect.succeed(CATALOGS[provider])
      : new ProviderError({ message: `${PROVIDER_NAMES[provider]} is not signed in. Sign in under Settings.` }),
  skills: (_, home) =>
    isSignedIn(home)
      ? Effect.succeed([
          { name: 'find-skills', description: 'Finds and installs skills' },
          { name: 'pdf:pdf', description: `Reads PDF files with ${PROVIDER_NAMES[provider]}` },
        ])
      : new ProviderError({ message: `${PROVIDER_NAMES[provider]} is not signed in. Sign in under Settings.` }),
  usage: (home) => {
    if (provider === 'local') return Effect.succeed([])
    if (!isSignedIn(home)) return new ProviderError({ message: 'Not signed in.' })
    if (home !== null || provider === 'codex')
      return Effect.succeed([{ period: 'Week', model: null, percent: 12, resetsAt: Date.now() + 26 * HOUR }])
    return Effect.succeed([
      { period: '5 hours', model: null, percent: 80, resetsAt: Date.now() + 1.5 * HOUR },
      { period: 'Week', model: null, percent: 27 + turns, resetsAt: Date.now() + 96 * HOUR },
      { period: 'Week', model: 'Fable', percent: 95, resetsAt: null },
    ])
  },
  start: ({ cwd, grants, permission, resume }) =>
    Effect.gen(function* () {
      const scope = yield* Effect.scope
      const events = yield* Queue.make<ProviderEvent, ProviderError>()
      let turn = 0
      const id = (name: string) => ItemId.make(`${resume === null ? 'new' : 'resumed'}-${Date.now()}-${turn}/${name}`)
      const emit = (...all: ReadonlyArray<ProviderEvent>) => Queue.offerAll(events, all)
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
          { _tag: 'ContextUsed', context: { used: 40_000 * turn, size: 200_000 } },
          { _tag: 'TurnEnded', failure: null },
        )
      }

      return {
        providerThreadId: resume ?? 'fake-thread',
        events: Stream.fromQueue(events),
        sendTurn: (message, settings, before) =>
          Effect.gen(function* () {
            turn++
            turns++
            const text = [...before, message].join('\n\n')
            yield* emit({ _tag: 'TurnStarted' })
            switch (text.split(' ', 1)[0]) {
              case 'wait':
                return
              case 'slow':
                yield* Effect.forkIn(Effect.delay(finish('Done at last.'), '1 second'), scope)
                return
              case 'settings':
                return yield* finish(JSON.stringify({ ...settings, permission, grants }))
              case 'write':
                writeFileSync(join(cwd, message.split(' ')[1] ?? ''), message)
                return yield* finish(`Wrote it. ${before.join(' ')}`)
              case 'crash':
                yield* Queue.fail(events, new ProviderError({ message: 'The fake agent crashed.' }))
                return
              case 'approve':
                command = {
                  id: id('command'),
                  status: 'running',
                  content: { _tag: 'Command', command: 'make test', output: '' },
                }
                yield* emit(
                  { _tag: 'ItemUpdated', item: command },
                  {
                    _tag: 'ApprovalRequested',
                    approval: {
                      id: ApprovalId.make(`approval-${turn}`),
                      title: 'Run this command?',
                      detail: 'make test',
                      reason: 'Needs network access',
                      options: ['accept', 'acceptForSession', 'decline'],
                    },
                  },
                )
                return
              default:
                yield* finish(`${resume === null ? 'Echo' : 'Resumed echo'}: ${text}`)
            }
          }),
        interrupt: Effect.asVoid(emit({ _tag: 'TurnEnded', failure: null })),
        respond: (_, decision) =>
          Effect.gen(function* () {
            const declined = decision === 'decline'
            yield* emit({
              _tag: 'ItemUpdated',
              item: {
                ...command,
                status: declined ? 'declined' : 'completed',
                content: { _tag: 'Command', command: 'make test', output: declined ? '' : 'ok' },
              },
            })
            yield* finish(`You chose ${decision}`)
          }),
      } satisfies Session
    }),
})

const plain = { efforts: ['low', 'high'], defaultEffort: 'low', speeds: [], defaultSpeed: 'standard', ultracode: false }
const speeds = ['Standard', 'Fast', 'Ultrafast'].map((name) => ({ id: name.toLowerCase(), name }))
const opus = { ...plain, efforts: ['low', 'high', 'max'], ultracode: true }
const CATALOGS: Record<Provider, Catalog> = {
  codex: {
    models: [
      { ...plain, id: 'sol', name: 'GPT-6-Sol', speeds: speeds.slice(0, 2) },
      { ...plain, id: 'sol-5', name: 'GPT-5.6-Sol', speeds },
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
    models: [{ ...plain, id: 'qwen3.8:27b', name: 'qwen3.8:27b', efforts: [], defaultEffort: null }],
    defaults: { ...UNSET, model: 'qwen3.8:27b' },
  },
}
export const layer = Layer.succeed(Drivers, {
  codex: driver('codex'),
  claude: driver('claude'),
  local: driver('local'),
})
