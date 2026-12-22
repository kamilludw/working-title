import { Schema } from 'effect'

export const ProjectId = Schema.String.pipe(Schema.brand('ProjectId'))
export type ProjectId = typeof ProjectId.Type
export const ThreadId = Schema.String.pipe(Schema.brand('ThreadId'))
export type ThreadId = typeof ThreadId.Type
export const ItemId = Schema.String.pipe(Schema.brand('ItemId'))
export type ItemId = typeof ItemId.Type
export const ApprovalId = Schema.String.pipe(Schema.brand('ApprovalId'))
export type ApprovalId = typeof ApprovalId.Type

export const Provider = Schema.Literals(['codex', 'claude'])
export type Provider = typeof Provider.Type
export const PROVIDER_NAMES: Record<Provider, string> = { codex: 'Codex', claude: 'Claude' }

export const Project = Schema.Struct({ id: ProjectId, name: Schema.String, path: Schema.String })
export type Project = typeof Project.Type

export const ThreadState = Schema.Union([
  Schema.TaggedStruct('Idle', {}),
  Schema.TaggedStruct('Starting', {}),
  Schema.TaggedStruct('Running', {}),
  Schema.TaggedStruct('AwaitingApproval', {}),
  Schema.TaggedStruct('Failed', { reason: Schema.String }),
])
export type ThreadState = typeof ThreadState.Type

export const isActive = (state: ThreadState) => state._tag !== 'Idle' && state._tag !== 'Failed'

export const Thread = Schema.Struct({
  id: ThreadId,
  projectId: ProjectId,
  provider: Provider,
  title: Schema.String,
  state: ThreadState,
})
export type Thread = typeof Thread.Type

export const Workspace = Schema.Struct({ projects: Schema.Array(Project), threads: Schema.Array(Thread) })
export type Workspace = typeof Workspace.Type

export const ItemStatus = Schema.Literals(['running', 'completed', 'failed', 'declined', 'interrupted'])
export type ItemStatus = typeof ItemStatus.Type

export const FileChange = Schema.Struct({
  path: Schema.String,
  kind: Schema.Literals(['add', 'delete', 'update']),
  diff: Schema.String,
})

export const ItemContent = Schema.Union([
  Schema.TaggedStruct('UserMessage', { text: Schema.String }),
  Schema.TaggedStruct('AgentMessage', { text: Schema.String }),
  Schema.TaggedStruct('Reasoning', { text: Schema.String }),
  Schema.TaggedStruct('Command', { command: Schema.String, output: Schema.String }),
  Schema.TaggedStruct('FileChange', { changes: Schema.Array(FileChange) }),
  Schema.TaggedStruct('Tool', { name: Schema.String, input: Schema.String, output: Schema.String }),
  Schema.TaggedStruct('Notice', { text: Schema.String }),
])
export type ItemContent = typeof ItemContent.Type

export const Item = Schema.Struct({ id: ItemId, status: ItemStatus, content: ItemContent })
export type Item = typeof Item.Type

export const Decision = Schema.Literals(['accept', 'acceptForSession', 'decline'])
export type Decision = typeof Decision.Type

export const Approval = Schema.Struct({
  id: ApprovalId,
  title: Schema.String,
  detail: Schema.String,
  reason: Schema.NullOr(Schema.String),
  options: Schema.Array(Decision),
})
export type Approval = typeof Approval.Type

/** What a thread's transcript is made of. The first event of every subscription is a `Snapshot`. */
export const ThreadEvent = Schema.Union([
  Schema.TaggedStruct('Snapshot', { items: Schema.Array(Item), approvals: Schema.Array(Approval) }),
  Schema.TaggedStruct('ItemUpserted', { item: Item }),
  Schema.TaggedStruct('ItemDelta', { itemId: ItemId, text: Schema.String }),
  Schema.TaggedStruct('ApprovalAdded', { approval: Approval }),
  Schema.TaggedStruct('ApprovalRemoved', { id: ApprovalId }),
])
export type ThreadEvent = typeof ThreadEvent.Type
