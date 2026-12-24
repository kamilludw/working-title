import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { Place } from '../domain.ts'
import { Rejected } from '../rejected.ts'

export const TerminalId = Schema.String.pipe(Schema.brand('TerminalId'))
export type TerminalId = typeof TerminalId.Type

/** Something a project offers to run. */
export const ProjectCommand = Schema.Struct({
  /** `script` is one of a package.json. */
  kind: Schema.Literals(['script', 'make', 'just']),
  name: Schema.String,
  /** Of the package.json, relative to the place. Empty for the place's own folder. */
  folder: Schema.String,
})
export type ProjectCommand = typeof ProjectCommand.Type

/** The parts of a test's name that are known. Between them is what only running it tells. */
export const TestName = Schema.Array(Schema.String)
export type TestName = typeof TestName.Type
/** Tests of one file. */
export const TestRun = Schema.Struct({
  kind: Schema.Literal('test'),
  path: Schema.String,
  tests: Schema.Union([
    /** `names`: of those that aren't in a group. */
    Schema.TaggedStruct('All', { names: Schema.Array(TestName) }),
    /** One test, or all in a group. `names`: from the outermost group to itself. */
    Schema.TaggedStruct('One', { names: Schema.Array(TestName), isGroup: Schema.Boolean }),
  ]),
})
export type TestRun = typeof TestRun.Type

export const Command = Schema.Union([ProjectCommand, TestRun])
export type Command = typeof Command.Type

export const isSameCommand = (a: Command, b: Command) => {
  if (a.kind === 'test' || b.kind === 'test') return JSON.stringify(a) === JSON.stringify(b)
  return a.kind === b.kind && a.name === b.name && a.folder === b.folder
}

export const Terminal = Schema.Struct({
  id: TerminalId,
  place: Place,
  /** The running program, or the folder while there is none. */
  name: Schema.String,
  /** Null for a shell. */
  command: Schema.NullOr(Command),
  state: Schema.Union([Schema.TaggedStruct('Running', {}), Schema.TaggedStruct('Ended', { code: Schema.Number })]),
})
export type Terminal = typeof Terminal.Type

/** A program in a terminal that listens on this computer. */
export const Server = Schema.Struct({
  port: Schema.Number,
  /** Another one after a restart. */
  pid: Schema.Number,
  /** Of its terminal. */
  name: Schema.String,
})
export type Server = typeof Server.Type

const Side = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_000 }))
const Size = { cols: Side, rows: Side }

/**
 * What happens on a screen. A subscription starts with `Restarted`, then what is remembered, then `Live`. For the first
 * one `Live` comes before what is remembered.
 */
export const TerminalEvent = Schema.Union([
  /** Start again with an empty screen. Also sent to someone who can't keep up. */
  Schema.TaggedStruct('Restarted', Size),
  Schema.TaggedStruct('Output', { data: Schema.String }),
  Schema.TaggedStruct('Resized', Size),
  Schema.TaggedStruct('Cleared', {}),
  Schema.TaggedStruct('Live', {}),
])
export type TerminalEvent = typeof TerminalEvent.Type

const Id = { terminalId: TerminalId }

/** Shells that the user types in, and project commands. */
export const TerminalRpc = RpcGroup.make(
  /** Those of every place, oldest first. */
  Rpc.make('WatchTerminals', { success: Schema.Array(Terminal), stream: true }),
  /** A shell, or a command. One that is running already is not started again. */
  Rpc.make('OpenTerminal', {
    payload: { place: Place, command: Schema.NullOr(Command), ...Size },
    success: TerminalId,
    error: Rejected,
  }),
  /** With `ask`, a terminal in which something runs stays open, and the answer is what runs. */
  Rpc.make('CloseTerminal', { payload: { ...Id, ask: Schema.Boolean }, success: Schema.NullOr(Schema.String) }),
  /** Ends when the terminal is closed. */
  Rpc.make('WatchTerminal', { payload: Id, success: TerminalEvent, stream: true }),
  Rpc.make('WriteTerminal', { payload: { ...Id, data: Schema.String } }),
  Rpc.make('ResizeTerminal', { payload: { ...Id, ...Size } }),
  /** Empties the screen, except for the line with the cursor. */
  Rpc.make('ClearTerminal', { payload: Id }),
  /** The files that a terminal's output means by `paths`, relative to its place. Null for what is no file in there. */
  Rpc.make('LocateFiles', {
    payload: { ...Id, paths: Schema.Array(Schema.String) },
    success: Schema.Array(Schema.NullOr(Schema.String)),
    error: Rejected,
  }),
  /** What the programs in a place's terminals listen on. Looks for it every two seconds, so only while it is shown. */
  Rpc.make('WatchServers', { payload: { place: Place }, success: Schema.Array(Server), stream: true }),
  /** `root`: of the place's own folder. `packages`: of every other package.json in it. */
  Rpc.make('ListCommands', {
    payload: { place: Place, where: Schema.Literals(['root', 'packages']) },
    success: Schema.Array(ProjectCommand),
    error: Rejected,
  }),
)
