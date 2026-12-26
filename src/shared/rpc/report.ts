import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { ProjectId, ThreadId, TokenUse } from '../domain.ts'
import { Commit } from './git.ts'

const Ticket = Schema.NullOr(Schema.String)

/** What the user did in a project. */
export const ProjectWork = Schema.Struct({
  projectId: ProjectId,
  /** Oldest first, each once however many copies of it a rebase left. */
  commits: Schema.Array(Schema.Struct({ commit: Commit, subject: Schema.String, ticket: Ticket })),
  chats: Schema.Array(Schema.Struct({ threadId: ThreadId, title: Schema.String, ticket: Ticket })),
  tokens: Schema.NullOr(TokenUse),
})
export type ProjectWork = typeof ProjectWork.Type

export const WorkedOn = Schema.Struct({
  projectId: ProjectId,
  number: Schema.Number,
  title: Schema.String,
  url: Schema.String,
  ticket: Ticket,
  what: Schema.Array(Schema.Literals(['opened', 'merged', 'reviewed'])),
})
export type WorkedOn = typeof WorkedOn.Type

/** From one moment until just before another, in milliseconds. */
export const Span = Schema.Struct({ from: Schema.Int, to: Schema.Int })
export type Span = typeof Span.Type

const problems = Schema.Array(Schema.String)
/** What the user did on a day. */
export const ReportRpc = RpcGroup.make(
  /** From this computer only. Projects without anything are left out. */
  Rpc.make('ReadWork', { payload: Span, success: Schema.Struct({ projects: Schema.Array(ProjectWork), problems }) }),
  /** Asks GitHub, which takes longer. `cut`: the projects for which it has more than it gives at once. */
  Rpc.make('ReadWorkedOn', {
    payload: Span,
    success: Schema.Struct({ found: Schema.Array(WorkedOn), cut: Schema.Array(ProjectId), problems }),
  }),
)
