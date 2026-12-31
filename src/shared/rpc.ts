import { Effect, Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import {
  Account,
  AccountId,
  AccountStatus,
  Answer,
  ApprovalId,
  Catalog,
  Grant,
  HostedProvider,
  ImageId,
  ItemContent,
  ItemId,
  Message,
  Permission,
  Place,
  Project,
  ProjectContext,
  ProjectId,
  QueuedId,
  Settings,
  SideAnswer,
  SignInStep,
  Skill,
  ThreadEvent,
  ThreadId,
  UsageLimit,
  Workspace,
} from './domain.ts'
import { Rejected } from './rejected.ts'
import { AttentionRpc } from './rpc/attention.ts'
import { BranchRpc } from './rpc/branches.ts'
import { BringInRpc } from './rpc/bringIn.ts'
import { CareRpc } from './rpc/care.ts'
import { ConflictRpc } from './rpc/conflicts.ts'
import { ContextRpc } from './rpc/context.ts'
import { DraftRpc } from './rpc/draft.ts'
import { FilesRpc } from './rpc/files.ts'
import { FollowUpsRpc } from './rpc/followUps.ts'
import { GitRpc } from './rpc/git.ts'
import { GitHubRpc } from './rpc/gitHub.ts'
import { HealthRpc } from './rpc/health.ts'
import { HistoryRpc } from './rpc/history.ts'
import { LanguageRpc } from './rpc/language.ts'
import { LookoutsRpc } from './rpc/lookouts.ts'
import { NeverRunRpc } from './rpc/neverRun.ts'
import { OverviewRpc } from './rpc/overview.ts'
import { PartsRpc } from './rpc/parts.ts'
import { ReportRpc } from './rpc/report.ts'
import { SchedulesRpc } from './rpc/schedules.ts'
import { ScratchRpc } from './rpc/scratch.ts'
import { SetAsideRpc } from './rpc/setAside.ts'
import { SlowGitRpc } from './rpc/slowGit.ts'
import { StartRpc } from './rpc/start.ts'
import { TerminalRpc } from './rpc/terminal.ts'
import { TicketsRpc } from './rpc/tickets.ts'
import { UndoRpc } from './rpc/undo.ts'
import { UsageRpc } from './rpc/usage.ts'
import { VersionsRpc } from './rpc/versions.ts'
import { WorktreesRpc } from './rpc/worktrees.ts'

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
  /** Only where the app looks for it, once its folder is gone. */
  Rpc.make('MoveProject', { payload: { projectId: ProjectId, path: Schema.String }, error: Rejected }),
  Rpc.make('DisallowCommand', { payload: { projectId: ProjectId, rule: Schema.String }, error: Rejected }),
  Rpc.make('DisallowReviewer', { payload: { projectId: ProjectId, provider: HostedProvider }, error: Rejected }),
  Rpc.make('DeleteProject', { payload: { projectId: ProjectId }, error: Rejected }),
  Rpc.make('RenameThread', { payload: { threadId: ThreadId, title: Schema.String }, error: Rejected }),
  Rpc.make('DeleteThread', { payload: { threadId: ThreadId }, error: Rejected }),
  Rpc.make('ConfigureThread', {
    payload: { threadId: ThreadId, accountId: AccountId, settings: Settings },
    error: Rejected,
  }),
  Rpc.make('SetPlanning', { payload: { threadId: ThreadId, planning: Schema.Boolean }, error: Rejected }),
  Rpc.make('SetPermission', { payload: { threadId: ThreadId, permission: Permission }, error: Rejected }),
  Rpc.make('ReadProjectContext', { payload: { projectId: ProjectId }, success: ProjectContext, error: Rejected }),
  Rpc.make('ListModels', {
    payload: { projectId: ProjectId, accountId: AccountId, maxAge: Schema.Number },
    success: Catalog,
    error: Rejected,
  }),
  Rpc.make('ListSkills', {
    payload: { place: Place, accountId: AccountId },
    success: Schema.Array(Skill),
    error: Rejected,
  }),
  Rpc.make('SetGrant', { payload: { grant: Grant, on: Schema.Boolean } }),
  /** While the agent works, the message waits for the end of the turn. `join`: unless that can take it. `now`: or stops it. */
  Rpc.make('SendTurn', {
    payload: { threadId: ThreadId, message: Message, when: Schema.Literals(['afterTurn', 'join', 'now']) },
    error: Rejected,
  }),
  /** Sends each line of the list in it as a message of its own, once the one before is done. */
  Rpc.make('SendLines', { payload: { threadId: ThreadId, message: Message }, error: Rejected }),
  /** The message that never reached the agent, whoever it is from. */
  Rpc.make('SendAgain', { payload: { threadId: ThreadId }, error: Rejected }),
  /** Goes back from a summary to the conversation from before `itemId`, which hears of what was said since. */
  Rpc.make('TakeWhole', { payload: { threadId: ThreadId, itemId: ItemId }, error: Rejected }),
  Rpc.make('TellEnded', { payload: { threadId: ThreadId }, error: Rejected }),
  Rpc.make('UnqueueMessage', { payload: { threadId: ThreadId, id: QueuedId }, error: Rejected }),
  Rpc.make('StopTask', { payload: { threadId: ThreadId, id: Schema.String }, error: Rejected }),
  /** Answers beside the conversation, which never knows of it. Closing it calls the question off. */
  Rpc.make('AskSide', {
    payload: { threadId: ThreadId, question: Schema.String, earlier: Schema.Array(SideAnswer) },
    success: Schema.String,
    error: Rejected,
  }),
  /** What Claude does now instead of one of its steps, asked four times. None of it runs. Closing it calls that off. */
  Rpc.make('AskAgain', {
    payload: { threadId: ThreadId, step: ItemId },
    success: Schema.Array(ItemContent),
    error: Rejected,
  }),
  /** Sends the first one that waits. The others follow when its turn ends. */
  Rpc.make('SendQueued', { payload: { threadId: ThreadId }, error: Rejected }),
  /** Keeps an image for as long as the thread exists. */
  Rpc.make('AddImage', { payload: { threadId: ThreadId, base64: Schema.String }, success: ImageId, error: Rejected }),
  /** As a `data:` URL, the only kind of image the page may show. */
  Rpc.make('ReadImage', { payload: { threadId: ThreadId, id: ImageId }, success: Schema.String, error: Rejected }),
  Rpc.make('Interrupt', { payload: { threadId: ThreadId }, error: Rejected }),
  Rpc.make('Respond', {
    payload: { threadId: ThreadId, approvalId: ApprovalId, answer: Answer },
    error: Rejected,
  }),
  /** The user has nothing to say to the question that offers replies. */
  Rpc.make('LeaveUnanswered', { payload: { threadId: ThreadId }, error: Rejected }),
  /** The user touched questions that would skip themselves, so they wait. */
  Rpc.make('Stay', { payload: { threadId: ThreadId, approvalId: ApprovalId }, error: Rejected }),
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
).merge(
  AttentionRpc,
  ContextRpc,
  GitRpc,
  FilesRpc,
  LanguageRpc,
  TerminalRpc,
  GitHubRpc,
  SchedulesRpc,
  FollowUpsRpc,
  LookoutsRpc,
  SetAsideRpc,
  StartRpc,
  UndoRpc,
  UsageRpc,
  WorktreesRpc,
  HistoryRpc,
  OverviewRpc,
  DraftRpc,
  ConflictRpc,
  ScratchRpc,
  HealthRpc,
  CareRpc,
  BranchRpc,
  SlowGitRpc,
  PartsRpc,
  VersionsRpc,
  BringInRpc,
  TicketsRpc,
  ReportRpc,
  NeverRunRpc,
)
