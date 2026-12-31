import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { ItemId, Place, ProjectId, ThreadId } from '../domain.ts'
import { Rejected } from '../rejected.ts'
import { Rival } from './start.ts'

/** A command that ran all tests in a chat, for the user to make the project's check. */
export const CheckOffer = Schema.Struct({
  projectId: ProjectId,
  command: Schema.String,
  /** The newest message then. With the next one the offer is gone. */
  after: ItemId,
})
export type CheckOffer = typeof CheckOffer.Type

/** What the app does by itself after an agent's turn. All of it is off until the user switches it on. */
export const Care = Schema.Struct({
  /** By project: the command that checks its work. */
  commands: Schema.Record(Schema.String, Schema.String),
  /** By project: the bots whose review comments go to an agent that looks after a pull request. */
  bots: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  /** By thread. */
  offers: Schema.Record(Schema.String, CheckOffer),
  /** By thread, for those that something was ever switched on for. */
  threads: Schema.Record(
    Schema.String,
    Schema.Struct({
      /** Whether its agent gets checks that fail. */
      fixing: Schema.Boolean,
      /** The number of the pull request that is looked after. */
      pullRequest: Schema.NullOr(Schema.Int),
      /** Whether its agent is kept going, until when if the user said so, and when it goes on at the latest while it rests. */
      going: Schema.NullOr(
        Schema.Struct({ until: Schema.NullOr(Schema.Number), goesOnBy: Schema.NullOr(Schema.Number) }),
      ),
    }),
  ),
})
export type Care = typeof Care.Type

/** A chat that answers the question of `main` too, without its answer, until `main` says how the two compare. */
export const SecondAnswer = Schema.Struct({
  threadId: ThreadId,
  main: ThreadId,
  /** `main` may still be at work, or the two are being compared. */
  isAnswered: Schema.Boolean,
})
export type SecondAnswer = typeof SecondAnswer.Type

export const CareRpc = RpcGroup.make(
  Rpc.make('WatchCare', { success: Care, stream: true }),
  /** An empty command means no checks, and that the user doesn't want to be offered one. */
  Rpc.make('SetCheckCommand', { payload: { projectId: ProjectId, command: Schema.String }, error: Rejected }),
  /** A check that has just failed goes to the agent at once. */
  Rpc.make('SetFixing', { payload: { threadId: ThreadId, on: Schema.Boolean }, error: Rejected }),
  /** Sends the agent on after each turn until nothing is left, or that moment. Null ends that. */
  Rpc.make('KeepGoing', {
    payload: { threadId: ThreadId, going: Schema.NullOr(Schema.Struct({ until: Schema.NullOr(Schema.Number) })) },
    error: Rejected,
  }),
  Rpc.make('StopCheck', { payload: { threadId: ThreadId } }),
  /** Ends the search for a bug in what a long run had changed. */
  Rpc.make('StopSearch', { payload: { threadId: ThreadId } }),
  /** The command that passed on exactly the files that are in the place's folder now. Null unless that is certain. */
  Rpc.make('WatchPassed', {
    payload: { place: Place },
    success: Schema.NullOr(Schema.String),
    error: Rejected,
    stream: true,
  }),
  /** Looks after a pull request of the thread's branch until it is merged or closed. Null ends that. */
  Rpc.make('LookAfter', { payload: { threadId: ThreadId, pullRequest: Schema.NullOr(Schema.Int) }, error: Rejected }),
  /** Whether the review comments of a bot count as news of a pull request, in all chats of the project. */
  Rpc.make('HearBot', {
    payload: { projectId: ProjectId, bot: Schema.String, on: Schema.Boolean },
    error: Rejected,
  }),
  /** The user lets the agent have the news that waited since its last turn was stopped or got no further. */
  Rpc.make('SendNews', { payload: { threadId: ThreadId }, error: Rejected }),
  Rpc.make('WatchSecondAnswers', { success: Schema.Array(SecondAnswer), stream: true }),
  /** Has another agent answer the last question of a thread too, without the answer. That tells how the two compare. */
  Rpc.make('AskUnseen', { payload: { threadId: ThreadId, other: Rival }, error: Rejected }),
)
