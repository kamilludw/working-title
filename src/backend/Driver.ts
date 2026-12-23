import { Context, type Effect, Schema, type Scope, type Stream } from 'effect'
import type { Approval, ApprovalId, Catalog, Decision, Item, ItemId, Provider, Settings } from '../shared/domain.ts'

/** `message` is shown to the user as is. */
export class ProviderError extends Schema.TaggedError<ProviderError>()('ProviderError', { message: Schema.String }) {}

/** The notice after which an agent has forgotten the messages before it, because the user asked for that. */
export const CLEARED = 'Claude no longer sees the messages above.'

export type ProviderEvent =
  | { readonly _tag: 'TurnStarted' }
  | { readonly _tag: 'TurnEnded'; readonly failure: string | null }
  | { readonly _tag: 'ItemUpdated'; readonly item: Item }
  | { readonly _tag: 'ItemDelta'; readonly itemId: ItemId; readonly text: string }
  | { readonly _tag: 'ApprovalRequested'; readonly approval: Approval }
  | { readonly _tag: 'ApprovalResolved'; readonly id: ApprovalId }
  | { readonly _tag: 'Notice'; readonly text: string }

export interface Session {
  /** The provider's own id for the conversation, needed to resume it later. Read it when a turn starts: it can change. */
  readonly providerThreadId: string
  /** Fails when the provider goes away; never ends normally. */
  readonly events: Stream.Stream<ProviderEvent, ProviderError>
  /** Completes once the provider accepted the turn. `history` tells a new conversation what happened in the thread. */
  readonly sendTurn: (text: string, settings: Settings, history: string | null) => Effect.Effect<void, ProviderError>
  /** Stops the turn. If the provider accepted a turn but has not started it yet, stops it as soon as it starts. */
  readonly interrupt: Effect.Effect<void, ProviderError>
  readonly respond: (id: ApprovalId, decision: Decision) => Effect.Effect<void, ProviderError>
}

export interface SessionConfig {
  readonly cwd: string
  readonly resume: string | null
}

export interface ProviderDriver {
  /** The session, and any process behind it that nothing else uses, lives as long as the scope. */
  readonly start: (config: SessionConfig) => Effect.Effect<Session, ProviderError, Scope.Scope>
  /** The models the user can pick in a project. Slow: it may have to start the agent. */
  readonly models: (cwd: string) => Effect.Effect<Catalog, ProviderError>
}

export class Drivers extends Context.Service<Drivers, Readonly<Record<Provider, ProviderDriver>>>()(
  'working-title/backend/Drivers',
) {}
