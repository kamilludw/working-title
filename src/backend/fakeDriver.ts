import { Effect, Layer, Queue, Stream } from 'effect'
import { ApprovalId, type Item, ItemId } from '../shared/domain.ts'
import { Drivers, type ProviderDriver, ProviderError, type ProviderEvent, type Session } from './Driver.ts'

/**
 * Stands in for a real agent in UI and thread tests. Every reply echoes the message; the first word picks extras:
 * `approve` asks before running a command, `wait` runs until interrupted, `crash` kills the provider.
 */
const driver: ProviderDriver = {
  start: ({ resume }) =>
    Effect.gen(function* () {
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
          { _tag: 'TurnEnded', failure: null },
        )
      }

      return {
        providerThreadId: resume ?? 'fake-thread',
        events: Stream.fromQueue(events),
        sendTurn: (text) =>
          Effect.gen(function* () {
            turn++
            yield* emit({ _tag: 'TurnStarted' })
            switch (text.split(' ', 1)[0]) {
              case 'wait':
                return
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
}
export const layer = Layer.succeed(Drivers, { codex: driver, claude: driver })
