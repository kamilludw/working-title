import { useEffect, useState } from 'react'
import { type General, QUICK_ASK_KEYS } from '../shared/general.ts'
import { Segments, Switch } from './Switch.tsx'

export const GeneralSettings = () => {
  const [general, setGeneral] = useState<General | null>(null)
  useEffect(() => {
    const read = () => void window.bridge.general().then(setGeneral)
    read()
    // The user may have been in System Settings.
    window.addEventListener('focus', read)
    return () => window.removeEventListener('focus', read)
  }, [])
  if (!general) return null
  const { openAtLogin, quickAsk } = general
  return (
    <div className="space-y-4">
      <div>
        <div className="flex items-center gap-4">
          <span>Quick ask</span>
          <Segments
            label="Quick ask"
            options={[{ id: 'off', name: 'Off' }, ...QUICK_ASK_KEYS.map((keys) => ({ id: keys, name: keys }))]}
            value={quickAsk?.keys ?? 'off'}
            disabled={false}
            onChange={(id) =>
              void window.bridge.setQuickAsk(QUICK_ASK_KEYS.find((keys) => keys === id) ?? null).then(setGeneral)
            }
          />
        </div>
        {quickAsk?.taken ? (
          <p role="alert" className="pt-1 text-bad">
            macOS or another app uses {quickAsk.keys} already. Choose another one.
          </p>
        ) : (
          <p className="pt-1 text-muted">Asks an agent from any app. Also in the menu bar.</p>
        )}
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
        {openAtLogin === null && <p className="pt-1 text-muted">Only in the packaged app.</p>}
        {openAtLogin === 'needsApproval' && (
          <p className="pt-1 text-warn">Allow it in System Settings → General → Login Items.</p>
        )}
      </div>
    </div>
  )
}
