import { Effect, Fiber, Stream } from 'effect'
import type { ProviderEvent, Session } from '../src/backend/Driver.ts'
import { type Decision, UNSET } from '../src/shared/domain.ts'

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
  yield* session.sendTurn(text, UNSET, null)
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
      { ...session, sendTurn: (text) => Effect.andThen(session.sendTurn(text, UNSET, null), session.interrupt) },
      'hang',
      'decline',
    ),
  }
})
