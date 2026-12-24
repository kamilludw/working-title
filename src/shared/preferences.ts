import { Schema, Struct } from 'effect'
import { ProjectId } from './domain.ts'

/** What the user is told about chats they aren't looking at. */
export const NotificationPreferences = Schema.Struct({
  finished: Schema.Boolean,
  needsYou: Schema.Boolean,
  sound: Schema.Boolean,
})
export type NotificationPreferences = typeof NotificationPreferences.Type

/** How a branch gets what is new in its base: by a merge, except in the projects in `rebase`. */
export const UpdatingPreferences = Schema.Struct({ rebase: Schema.Array(ProjectId) })

/** Agents can use the preview, except in the projects in `withoutAgents`. */
export const PreviewPreferences = Schema.Struct({ withoutAgents: Schema.Array(ProjectId) })
/** The keys that aren't the standard ones, by command. Null for none. */
export const ShortcutPreferences = Schema.Struct({
  changed: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
})

/** What the user chose for the whole app. Every area is a struct, and can grow: what isn't stored yet has its default. */
export const Preferences = Schema.Struct({
  notifications: NotificationPreferences,
  updating: UpdatingPreferences,
  preview: PreviewPreferences,
  shortcuts: ShortcutPreferences,
})
export type Preferences = typeof Preferences.Type
export const DEFAULT_PREFERENCES: Preferences = {
  notifications: { finished: true, needsYou: true, sound: false },
  updating: { rebase: [] },
  preview: { withoutAgents: [] },
  shortcuts: { changed: {} },
}

/** Whole areas; the others stay as they are. */
export const PreferenceChanges = Preferences.mapFields(Struct.map(Schema.optionalKey))
export type PreferenceChanges = typeof PreferenceChanges.Type
