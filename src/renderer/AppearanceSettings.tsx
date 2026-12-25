import { useEffect, useState } from 'react'
import { type Appearance, THEMES, ZOOMS } from '../shared/appearance.ts'
import { About } from './About.tsx'
import { Segments } from './Switch.tsx'

const NAMES: Record<Appearance['theme'], string> = { system: 'System', light: 'Light', dark: 'Dark' }

export const AppearanceSettings = () => {
  const [appearance, setAppearance] = useState<Appearance | null>(null)
  useEffect(() => {
    const read = () => void window.bridge.appearance().then(setAppearance)
    read()
    // The size may change with the keys, which makes the page wider or narrower.
    window.addEventListener('resize', read)
    return () => window.removeEventListener('resize', read)
  }, [])
  if (!appearance) return null
  const set = (changes: Partial<Appearance>) => {
    const next = { ...appearance, ...changes }
    setAppearance(next)
    void window.bridge.setAppearance(next)
  }
  return (
    <div className="grid w-fit grid-cols-[auto_auto] items-center justify-items-start gap-x-4 gap-y-1 @max-[400px]:grid-cols-1">
      <span>Theme</span>
      <Segments
        label="Theme"
        options={THEMES.map((id) => ({ id, name: NAMES[id] }))}
        value={appearance.theme}
        disabled={false}
        onChange={(id) => set({ theme: THEMES.find((theme) => theme === id) ?? 'system' })}
      />
      <span className="@max-[400px]:hidden" />
      <div className="pb-2">
        <About>System follows macOS.</About>
      </div>
      <span>Size</span>
      <Segments
        label="Size"
        options={ZOOMS.map((zoom) => ({ id: String(zoom), name: `${Math.round(zoom * 100)}%` }))}
        value={String(appearance.zoom)}
        disabled={false}
        onChange={(id) => set({ zoom: Number(id) })}
      />
      <span className="@max-[400px]:hidden" />
      <About>How large text and everything else is. The same as ⌘+ and ⌘−; ⌘0 goes back to 100%.</About>
    </div>
  )
}
