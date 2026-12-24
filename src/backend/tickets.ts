import { Effect, SubscriptionRef } from 'effect'
import { SqlClient } from 'effect/sql'
import { Rejected } from '../shared/rejected.ts'
import { TicketsRpc } from '../shared/rpc/tickets.ts'
import { ticketAddressFrom } from '../shared/ticket.ts'
import { Threads } from './Threads.ts'

/** What answers `TicketsRpc`. */
export const ticketHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const threads = yield* Threads
  const read = sql<{ id: string; ticketAddress: string }>`
    SELECT id, ticketAddress FROM projects WHERE ticketAddress IS NOT NULL`.pipe(
    Effect.map((rows) => Object.fromEntries(rows.map(({ id, ticketAddress }) => [id, ticketAddress]))),
    Effect.orDie,
  )
  const addresses = yield* SubscriptionRef.make<Readonly<Record<string, string>>>(yield* read)
  return TicketsRpc.of({
    WatchTicketAddresses: () => SubscriptionRef.changes(addresses),
    SetTicketAddress: Effect.fnUntraced(function* ({ address: typed, projectId }) {
      yield* threads.findProject(projectId)
      const address = typed.trim() === '' ? null : ticketAddressFrom(typed)
      if (address === null && typed.trim() !== '')
        return yield* new Rejected({
          message: 'That needs to be an https address with {{TICKET}} in it, or the address of a ticket.',
        })
      yield* sql`UPDATE projects SET ticketAddress = ${address} WHERE id = ${projectId}`.pipe(Effect.orDie)
      yield* SubscriptionRef.set(addresses, yield* read)
    }),
  })
})
