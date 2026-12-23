import { useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { useState } from 'react'
import type { NotificationPreferences } from '../shared/preferences.ts'
import { type Call, preferencesAtom } from './backend.ts'
import { Switch } from './Switch.tsx'

const SWITCHES: ReadonlyArray<{ readonly key: keyof NotificationPreferences; readonly label: string }> = [
  { key: 'finished', label: 'Finished' },
  { key: 'needsYou', label: 'Needs you' },
  { key: 'sound', label: 'Sound' },
]

export const NotificationSettings = ({ call }: { readonly call: (request: Call) => Promise<boolean> }) => {
  const preferences = useAtomValue(preferencesAtom)
  const [saving, setSaving] = useState(false)
  if (!AsyncResult.isSuccess(preferences)) return null
  const { notifications } = preferences.value
  const set = async (changed: Partial<NotificationPreferences>) => {
    setSaving(true)
    await call((client) => client('SetPreferences', { changes: { notifications: { ...notifications, ...changed } } }))
    setSaving(false)
  }
  return (
    <>
      <p className="pb-2 text-muted">About chats you aren’t looking at.</p>
      <div className="grid w-40 gap-2 [&>label]:justify-between">
        {SWITCHES.map(({ key, label }) => (
          <Switch
            key={key}
            label={label}
            checked={notifications[key]}
            disabled={saving}
            onChange={(on) => set({ [key]: on })}
          />
        ))}
      </div>
    </>
  )
}
