import { Effect, Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import {
  Account,
  AccountId,
  AccountStatus,
  ApprovalId,
  Catalog,
  Decision,
  Grant,
  HostedProvider,
  Permission,
  Project,
  ProjectContext,
  ProjectId,
  Settings,
  SignInStep,
  Skill,
  Thread,
  ThreadEvent,
  ThreadId,
  UsageLimit,
  Workspace,
} from './domain.ts'
import { Rejected } from './rejected.ts'
import { ContextRpc } from './rpc/context.ts'
import { FilesRpc } from './rpc/files.ts'
import { GitRpc } from './rpc/git.ts'
import { GitHubRpc } from './rpc/gitHub.ts'
import { SchedulesRpc } from './rpc/schedules.ts'
import { TerminalRpc } from './rpc/terminal.ts'
import { UndoRpc } from './rpc/undo.ts'

/** A name the user typed. */
export const nameFrom = (text: string) => {
  const name = text.trim()
  return name === '' ? new Rejected({ message: 'A name can’t be empty.' }) : Effect.succeed(name)
}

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
    payload: { threadId: ThreadId, accountId: AccountId, settings: Settings },
    error: Rejected,
  }),
  Rpc.make('SetPermission', { payload: { threadId: ThreadId, permission: Permission }, error: Rejected }),
  Rpc.make('ReadProjectContext', { payload: { projectId: ProjectId }, success: ProjectContext, error: Rejected }),
  Rpc.make('ListModels', {
    payload: { projectId: ProjectId, accountId: AccountId },
    success: Catalog,
    error: Rejected,
  }),
  Rpc.make('ListSkills', {
    payload: { projectId: ProjectId, accountId: AccountId },
    success: Schema.Array(Skill),
    error: Rejected,
  }),
  Rpc.make('SetGrant', { payload: { grant: Grant, on: Schema.Boolean } }),
  Rpc.make('SendTurn', { payload: { threadId: ThreadId, text: Schema.String }, error: Rejected }),
  Rpc.make('Interrupt', { payload: { threadId: ThreadId }, error: Rejected }),
  Rpc.make('Respond', {
    payload: { threadId: ThreadId, approvalId: ApprovalId, decision: Decision },
    error: Rejected,
  }),
  Rpc.make('AddAccount', { payload: { provider: HostedProvider }, success: Account, error: Rejected }),
  Rpc.make('RenameAccount', { payload: { accountId: AccountId, name: Schema.String }, error: Rejected }),
  Rpc.make('RemoveAccount', { payload: { accountId: AccountId }, error: Rejected }),
  Rpc.make('AccountStatus', { payload: { accountId: AccountId }, success: AccountStatus, error: Rejected }),
  Rpc.make('AccountUsage', {
    payload: { accountId: AccountId },
    success: Schema.Array(UsageLimit),
    error: Rejected,
  }),
  /** Ends once signed in. Closing it cancels. */
  Rpc.make('SignIn', { payload: { accountId: AccountId }, success: SignInStep, error: Rejected, stream: true }),
  Rpc.make('SubmitCode', { payload: { accountId: AccountId, code: Schema.String }, error: Rejected }),
).merge(ContextRpc, GitRpc, FilesRpc, TerminalRpc, GitHubRpc, SchedulesRpc, UndoRpc)
