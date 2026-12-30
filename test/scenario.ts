import { Effect, Fiber, Stream } from 'effect'
import type { ProviderEvent, Session } from '../src/backend/Driver.ts'
import { type Decision, QueuedId, UNSET } from '../src/shared/domain.ts'

/** Runs one turn to its end and returns what the driver reported, answering every approval the same way. */
export const runTurn = Effect.fnUntraced(function* (
  session: Session,
  text: string,
  decision: Decision | 'stop' | 'accept, then stop',
) {
  const events: Array<ProviderEvent> = []
  const turn = yield* session.events.pipe(
    Stream.tap((event) => {
      events.push(event)
      if (event._tag === 'ApprovalRequested') {
        if (decision === 'stop') return session.interrupt
        if (decision !== 'accept, then stop') return session.respond(event.approval.id, decision)
        // Gives the command time to start.
        return Effect.andThen(
          session.respond(event.approval.id, 'accept'),
          Effect.delay(session.interrupt, '500 millis'),
        )
      }
      if (event._tag === 'ItemDelta' && event.text === 'thinking forever') return session.interrupt
      return Effect.void
    }),
    Stream.takeUntil((event) => event._tag === 'TurnEnded'),
    Stream.runDrain,
    Effect.forkChild({ startImmediately: true }),
  )
  yield* session.sendTurn(text, UNSET, [])
  yield* Fiber.join(turn)
  return events
})

/** The recorded conversation. The recorder's fake model answers each text in a fixed way. */
export const scenario = Effect.fnUntraced(function* (session: Session) {
  return {
    accepted: yield* runTurn(session, 'run and edit', 'accept'),
    declined: yield* runTurn(session, 'run only', 'decline'),
    interrupted: yield* runTurn(session, 'hang', 'decline'),
    failed: yield* runTurn(session, 'fail', 'decline'),
  }
})

/** Claude's differs where Claude does: a stopped command, background subagents, and an early Stop that it would forget. */
export const claudeScenario = Effect.fnUntraced(function* (session: Session) {
  return {
    ...(yield* scenario(session)),
    stoppedWaiting: yield* runTurn(session, 'run never', 'stop'),
    stoppedRunning: yield* runTurn(session, 'run slowly', 'accept, then stop'),
    delegated: yield* runTurn(session, 'delegate', 'accept'),
    stoppedEarly: yield* runTurn(
      { ...session, sendTurn: (text) => Effect.andThen(session.sendTurn(text, UNSET, []), session.interrupt) },
      'hang',
      'decline',
    ),
  }
})

export const STEERED = QueuedId.make('22222222-2222-4222-8222-222222222222')

/** Gives Claude a message while a command takes long, its own or a subagent's. */
export const steerScenario = Effect.fnUntraced(function* (session: Session, text: 'run long' | 'delegate and wait') {
  // Gives the command time to start.
  const steer = Effect.delay(Effect.orDie(session.steer(STEERED, 'also this', [])), '3 seconds')
  const respond: Session['respond'] = (id, answer) => Effect.andThen(session.respond(id, answer), steer)
  return yield* runTurn({ ...session, respond }, text, 'accept')
})

/** Stops the first of two subagents once both run a command. */
export const stopSubagentScenario = Effect.fnUntraced(function* (
  session: Session,
  text: 'delegate twice' | 'delegate twice behind',
) {
  const tasks = new Map<string, string>()
  let asked = 0
  const events = session.events.pipe(
    Stream.tap((event) =>
      Effect.sync(() => {
        if (event._tag !== 'ItemUpdated' || event.item.content._tag !== 'Subagent') return
        const { name, task } = event.item.content
        if (task !== undefined) tasks.set(name, task)
      }),
    ),
  )
  const respond: Session['respond'] = (id, answer) =>
    Effect.andThen(
      session.respond(id, answer),
      Effect.suspend(() =>
        // Gives the commands time to start.
        ++asked === 2 ? Effect.delay(session.stopTask(tasks.get('Long') ?? ''), '1 second') : Effect.void,
      ),
    )
  return yield* runTurn({ ...session, events, respond }, text, 'accept')
})
