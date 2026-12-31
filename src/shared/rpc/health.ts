import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { HostedProvider } from '../domain.ts'

/** How long one may take to tell its version, in seconds. A busy Mac can need more than ten to start an agent. */
export const PATIENCE = 30

/** A program of the user's. Paths never name the home folder. */
export const Installed = Schema.Union([
  Schema.TaggedStruct('Found', {
    path: Schema.String,
    version: Schema.String,
    /** The one this build was tested with, when that is older. */
    tested: Schema.optionalKey(Schema.String),
  }),
  Schema.TaggedStruct('TooOld', { path: Schema.String, version: Schema.String, minimum: Schema.String }),
  /** It is there, but doesn't tell its version. What it says instead may be private, and this goes into the report. */
  Schema.TaggedStruct('Broken', { path: Schema.String, isSlow: Schema.Boolean, install: Schema.String }),
  /** `install`: what the user can do about it. */
  Schema.TaggedStruct('Missing', { install: Schema.String }),
])
export type Installed = typeof Installed.Type

export const Health = Schema.Struct({
  app: Schema.String,
  electron: Schema.String,
  agents: Schema.Array(Schema.Struct({ provider: HostedProvider, installed: Installed })),
  git: Installed,
  gh: Installed,
  /** `unknown` when GitHub didn't say. Null without `gh`. */
  gitHub: Schema.NullOr(Schema.Literals(['signedIn', 'signedOut', 'unknown'])),
  /** `takesNewest`: also versions that came out just now, when nothing says how long to wait. Null without npm. */
  npm: Schema.NullOr(Schema.Struct({ installed: Installed, takesNewest: Schema.Boolean })),
  /** Whether `timeout` is on the user's PATH: macOS has none. */
  hasTimeout: Schema.Boolean,
  /** On the user's PATH. Null when there is none, and then `wanted` is the command to install. */
  languages: Schema.Array(
    Schema.Struct({ name: Schema.String, server: Schema.NullOr(Schema.String), wanted: Schema.String }),
  ),
  shell: Schema.String,
  /** Whether it has told its environment. */
  shellAnswered: Schema.Boolean,
  /** In bytes. */
  database: Schema.Number,
  images: Schema.Number,
  /** `newest`: the day of the last daily one, as `2026-12-24`. */
  backups: Schema.Struct({ count: Schema.Number, bytes: Schema.Number, newest: Schema.NullOr(Schema.String) }),
  /** How many run now. */
  running: Schema.Struct({ agents: Schema.Number, terminals: Schema.Number }),
})
export type Health = typeof Health.Type

export const HealthRpc = RpcGroup.make(Rpc.make('ReadHealth', { success: Health }))
