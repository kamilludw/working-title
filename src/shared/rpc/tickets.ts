import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { ProjectId } from '../domain.ts'
import { Rejected } from '../rejected.ts'

/** Where the tickets of projects are, so that their keys can be links. */
export const TicketsRpc = RpcGroup.make(
  /** By project, such as `https://example.atlassian.net/browse/{{TICKET}}`. */
  Rpc.make('WatchTicketAddresses', { success: Schema.Record(Schema.String, Schema.String), stream: true }),
  /** Also takes the address of one ticket. An empty one ends the links. */
  Rpc.make('SetTicketAddress', { payload: { projectId: ProjectId, address: Schema.String }, error: Rejected }),
)
