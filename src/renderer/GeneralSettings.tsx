import { useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { useEffect, useState } from 'react'
import { THEMES, type Theme } from '../shared/appearance.ts'
import { type General, QUICK_ASK_KEYS } from '../shared/general.ts'
import { type Waits, waitsOf } from '../shared/limits.ts'
import { About } from './About.tsx'
import { type Call, preferencesAtom } from './backend.ts'
import { NotificationSettings } from './NotificationSettings.tsx'
import { Segments, Switch } from './Switch.tsx'

const WAITS: ReadonlyArray<{ readonly id: Waits; readonly name: string }> = [
  { id: 'off', name: 'Off' },
  { id: 'hours', name: 'Within 12 hours' },
  { id: 'always', name: 'Always' },
]

const THEME_NAMES: Record<Theme, string> = { system: 'System', light: 'Light', dark: 'Dark' }

export const GeneralSettings = ({ call }: { readonly call: (request: Call) => Promise<boolean> }) => {
  const preferences = useAtomValue(preferencesAtom)
  const [general, setGeneral] = useState<General | null>(null)
  useEffect(() => {
    const read = () => void window.bridge.general().then(setGeneral)
    read()
    // The user may have been in System Settings.
    window.addEventListener('focus', read)
    return () => window.removeEventListener('focus', read)
  }, [])
  if (!general) return null
  const { openAtLogin, quickAsk, stayAwake, theme } = general
  return (
    <div className="space-y-4">
      <div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <span>Quick ask</span>
          <Segments
            label="Quick ask"
            options={[{ id: 'off', name: 'Off' }, ...QUICK_ASK_KEYS.map((keys) => ({ id: keys, name: keys }))]}
            value={quickAsk ?? 'off'}
            disabled={false}
            onChange={(id) =>
              void window.bridge.setQuickAsk(QUICK_ASK_KEYS.find((keys) => keys === id) ?? null).then(setGeneral)
            }
          />
        </div>
        <About>
          Opens a small window over any app, to ask an agent something. Also in the menu bar. If another app uses the
          same shortcut, choose another one.
        </About>
      </div>
      <div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <span>Theme</span>
          <Segments
            label="Theme"
            options={THEMES.map((id) => ({ id, name: THEME_NAMES[id] }))}
            value={theme}
            disabled={false}
            onChange={(id) =>
              void window.bridge.setTheme(THEMES.find((known) => known === id) ?? 'system').then(setGeneral)
            }
          />
        </div>
        <About>System follows macOS. For the size of everything press ⌘+, ⌘− or ⌘0.</About>
      </div>
      <div>
        <div className="w-fit">
          <Switch
            label="Stay awake while a chat works"
            checked={stayAwake}
            disabled={false}
            onChange={(on) => void window.bridge.setStayAwake(on).then(setGeneral)}
          />
        </div>
        <About>
          On mains power, this Mac stays awake until the chats are done, and for a message that goes by itself, or a
          timer that Claude has set, within 12 hours. While you look after a pull request, also for its checks, for up
          to two hours. On battery only until the chats are done, and down to 20%. Then a notification says how many
          chats stop when it sleeps. The screen still turns off, and closing the lid still puts it to sleep.
        </About>
      </div>
      <div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <span>Go on after a plan limit</span>
          <Segments
            label="Go on after a plan limit"
            options={WAITS}
            value={AsyncResult.isSuccess(preferences) ? waitsOf(preferences.value.limits) : null}
            disabled={!AsyncResult.isSuccess(preferences)}
            onChange={(id) => {
              const limits = { goOn: id !== 'off', always: id === 'always' }
              void call((client) => client('SetPreferences', { changes: { limits } }))
            }}
          />
        </div>
        <About>
          When a plan is used up, its chats go on by themselves once it resets, with the same account, model and
          permission, Full access too. This uses your plan while you are away. With Always, work can start days later.
          At most three times until you write.
        </About>
      </div>
      <div>
        <div className="w-fit">
          <Switch
            label="Open at login"
            checked={openAtLogin === 'on' || openAtLogin === 'needsApproval'}
            disabled={openAtLogin === null}
            onChange={(on) => void window.bridge.setOpenAtLogin(on).then(setGeneral)}
          />
        </div>
        <About>Starts Hearthside when you log in to this Mac, so that schedules and Quick ask work from then on.</About>
        {openAtLogin === null && <p className="pt-1 text-muted">Only in the packaged app.</p>}
        {openAtLogin === 'needsApproval' && (
          <p className="pt-1 text-warn">Allow it in System Settings → General → Login Items.</p>
        )}
      </div>
      <NotificationSettings call={call} />
    </div>
  )
}
