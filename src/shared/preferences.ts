import { Schema, Struct } from 'effect'

/** What the user is told about chats they aren't looking at. */
export const NotificationPreferences = Schema.Struct({
  finished: Schema.Boolean,
  needsYou: Schema.Boolean,
  sound: Schema.Boolean,
})
export type NotificationPreferences = typeof NotificationPreferences.Type

/** What the user chose for the whole app. Every area is a struct, and can grow: what isn't stored yet has its default. */
export const Preferences = Schema.Struct({ notifications: NotificationPreferences })
export type Preferences = typeof Preferences.Type
export const DEFAULT_PREFERENCES: Preferences = {
  notifications: { finished: true, needsYou: true, sound: false },
}

/** Whole areas; the others stay as they are. */
export const PreferenceChanges = Preferences.mapFields(Struct.map(Schema.optionalKey))
export type PreferenceChanges = typeof PreferenceChanges.Type
