import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import {
  ApprovalId,
  Catalog,
  Decision,
  Project,
  ProjectId,
  Provider,
  Settings,
  Thread,
  ThreadEvent,
  ThreadId,
  Workspace,
} from './domain.ts'

/** A request the user can understand and act on; anything else is a defect. */
export class Rejected extends Schema.TaggedError<Rejected>()('Rejected', { message: Schema.String }) {}

export const BackendRpc = RpcGroup.make(
  Rpc.make('WatchWorkspace', { success: Workspace, stream: true }),
  Rpc.make('WatchThread', { payload: { threadId: ThreadId }, success: ThreadEvent, error: Rejected, stream: true }),
  Rpc.make('AddProject', { payload: { path: Schema.String }, success: Project, error: Rejected }),
  Rpc.make('RenameProject', { payload: { projectId: ProjectId, name: Schema.String }, error: Rejected }),
  Rpc.make('DeleteProject', { payload: { projectId: ProjectId }, error: Rejected }),
  Rpc.make('CreateThread', { payload: { projectId: ProjectId }, success: Thread, error: Rejected }),
  Rpc.make('RenameThread', { payload: { threadId: ThreadId, title: Schema.String }, error: Rejected }),
  Rpc.make('DeleteThread', { payload: { threadId: ThreadId }, error: Rejected }),
  Rpc.make('ConfigureThread', {
    payload: { threadId: ThreadId, provider: Provider, settings: Settings },
    error: Rejected,
  }),
  Rpc.make('ListModels', { payload: { projectId: ProjectId, provider: Provider }, success: Catalog, error: Rejected }),
  Rpc.make('SendTurn', { payload: { threadId: ThreadId, text: Schema.String }, error: Rejected }),
  Rpc.make('Interrupt', { payload: { threadId: ThreadId }, error: Rejected }),
  Rpc.make('Respond', {
    payload: { threadId: ThreadId, approvalId: ApprovalId, decision: Decision },
    error: Rejected,
  }),
)
