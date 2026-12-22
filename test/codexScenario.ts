import { Effect, Fiber, Stream } from 'effect'
import type { ProviderEvent, Session } from '../src/backend/Driver.ts'
import type { Decision } from '../src/shared/domain.ts'

/** Runs one turn to its end and returns what the driver reported, answering every approval the same way. */
export const runTurn = Effect.fnUntraced(function* (session: Session, text: string, decision: Decision) {
  const events: Array<ProviderEvent> = []
  const turn = yield* session.events.pipe(
    Stream.tap((event) => {
      events.push(event)
      if (event._tag === 'ApprovalRequested') return session.respond(event.approval.id, decision)
      if (event._tag === 'ItemDelta' && event.text === 'thinking forever') return session.interrupt
      return Effect.void
    }),
    Stream.takeUntil((event) => event._tag === 'TurnEnded'),
    Stream.runDrain,
    Effect.forkChild({ startImmediately: true }),
  )
  yield* session.sendTurn(text)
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
