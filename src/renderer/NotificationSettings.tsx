import { useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { useEffect, useState } from 'react'
import type { NotificationPreferences } from '../shared/preferences.ts'
import { About } from './About.tsx'
import { type Call, preferencesAtom } from './backend.ts'
import { Switch } from './Switch.tsx'

const SWITCHES: ReadonlyArray<{
  readonly key: keyof NotificationPreferences
  readonly label: string
  readonly about: string
}> = [
  { key: 'finished', label: 'Finished', about: 'When an agent is done with what you asked, or failed.' },
  { key: 'needsYou', label: 'Needs you', about: 'When an agent waits for a permission or an answer.' },
  {
    key: 'sound',
    label: 'Sound',
    about: 'A knock: it waits for you. A soft click: it is done. Without it they are silent.',
  },
]

export const NotificationSettings = ({ call }: { readonly call: (request: Call) => Promise<boolean> }) => {
  const preferences = useAtomValue(preferencesAtom)
  const [saving, setSaving] = useState(false)
  const [refused, setRefused] = useState(false)
  useEffect(() => {
    const read = () => void window.bridge.areNotificationsRefused().then(setRefused)
    read()
    window.addEventListener('focus', read)
    return () => window.removeEventListener('focus', read)
  }, [])
  if (!AsyncResult.isSuccess(preferences)) return null
  const { notifications } = preferences.value
  const set = async (changed: Partial<NotificationPreferences>) => {
    setSaving(true)
    await call((client) => client('SetPreferences', { changes: { notifications: { ...notifications, ...changed } } }))
    setSaving(false)
  }
  return (
    <section aria-label="Notifications">
      <h2 className="font-semibold">Notifications</h2>
      <p className="pb-2 text-muted">Only about chats that you aren’t looking at, and when Hearthside stops working.</p>
      {refused && (
        <p className="pb-2 text-warn">
          macOS didn’t show the last one. Allow Hearthside in System Settings → Notifications.
        </p>
      )}
      <div className="space-y-3">
        {SWITCHES.map(({ about, key, label }) => (
          <div key={key}>
            <div className="w-32 [&>label]:justify-between">
              <Switch
                label={label}
                checked={notifications[key]}
                disabled={saving}
                onChange={(on) => set({ [key]: on })}
              />
            </div>
            <About>{about}</About>
          </div>
        ))}
      </div>
    </section>
  )
}
