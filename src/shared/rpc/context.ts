import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { ProjectId } from '../domain.ts'
import { Rejected } from '../rejected.ts'

/** A text that both agents read. */
export const SharedDoc = Schema.Union([
  /** The user's own `AGENTS.md`. */
  Schema.TaggedStruct('Instructions', {}),
  Schema.TaggedStruct('Memory', { projectId: ProjectId, file: Schema.String }),
  Schema.TaggedStruct('Skill', { name: Schema.String }),
])
export type SharedDoc = typeof SharedDoc.Type

/** `version` says what the text was, so that saving can't undo what an agent wrote meanwhile. Null: no file yet. */
const DocText = Schema.Struct({ text: Schema.String, version: Schema.NullOr(Schema.String) })

export const MemoryNote = Schema.Struct({
  file: Schema.String,
  name: Schema.String,
  description: Schema.String,
  /** In milliseconds, as `Date.now()`. */
  changedAt: Schema.Number,
})
export type MemoryNote = typeof MemoryNote.Type

export const ProjectMemory = Schema.Struct({
  notes: Schema.Array(MemoryNote),
  /** Null when it says nothing. It can say something without a note. */
  index: Schema.NullOr(Schema.Struct({ lines: Schema.Number, characters: Schema.Number, unseen: Schema.Number })),
})
export type ProjectMemory = typeof ProjectMemory.Type

/** What Claude keeps about a project when it runs outside this app. */
export const ClaudesMemory = Schema.Union([
  Schema.TaggedStruct('Apart', { notes: Schema.Number }),
  /** It is the project's memory here too. `before`: where the notes from until then are kept. */
  Schema.TaggedStruct('Used', { before: Schema.NullOr(Schema.String) }),
])
export type ClaudesMemory = typeof ClaudesMemory.Type

export const McpServerInfo = Schema.Struct({
  name: Schema.String,
  /** The command line or address. */
  runs: Schema.String,
  /** Agents don't get one that isn't. */
  isValid: Schema.Boolean,
  /** Environment variables it takes from the user's shell, and whether they are set there. Never their values. */
  needs: Schema.Array(Schema.Struct({ name: Schema.String, isSet: Schema.Boolean })),
})
export type McpServerInfo = typeof McpServerInfo.Type

export const SharedSkill = Schema.Struct({
  name: Schema.String,
  /** Why Codex leaves it out, as far as that shows without asking it. */
  codexLacksIt: Schema.NullOr(Schema.Literals(['NoDescription', 'IsLink', 'NameTooLong', 'IsHidden', 'OtherCase'])),
})
export type SharedSkill = typeof SharedSkill.Type

/** What is in `~/.agents`. */
export const ContextRpc = RpcGroup.make(
  Rpc.make('ReadDoc', { payload: { doc: SharedDoc }, success: DocText, error: Rejected }),
  /** `version` is what `ReadDoc` or the last save returned. */
  Rpc.make('SaveDoc', { payload: { doc: SharedDoc, ...DocText.fields }, success: DocText, error: Rejected }),
  Rpc.make('ListMemory', { payload: { projectId: ProjectId }, success: ProjectMemory, error: Rejected }),
  /** The files that no chat has opened for a month. Beside the list, which must not wait for it. */
  Rpc.make('ListUnopened', {
    payload: { projectId: ProjectId },
    success: Schema.Array(Schema.String),
    error: Rejected,
  }),
  /** To the Trash, with its line in the index. `changedAt` is what `ListMemory` told. */
  Rpc.make('DeleteMemory', {
    payload: { projectId: ProjectId, file: Schema.String, changedAt: Schema.Number },
    error: Rejected,
  }),
  /** Null when Claude has no notes of its own about this project. */
  Rpc.make('FindClaudesMemory', {
    payload: { projectId: ProjectId },
    success: Schema.NullOr(ClaudesMemory),
    error: Rejected,
  }),
  /** Makes it the memory of this project, with the notes from here joined in. */
  Rpc.make('UseClaudesMemory', { payload: { projectId: ProjectId }, error: Rejected }),
  Rpc.make('ListSharedSkills', { success: Schema.Array(SharedSkill), error: Rejected }),
  Rpc.make('ListMcpServers', { success: Schema.Array(McpServerInfo), error: Rejected }),
  Rpc.make('AddMcpServer', {
    payload: { name: Schema.String, runs: Schema.String, needs: Schema.Array(Schema.String) },
    error: Rejected,
  }),
  Rpc.make('RemoveMcpServer', { payload: { name: Schema.String }, error: Rejected }),
)
