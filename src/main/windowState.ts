import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { app, type BrowserWindow, nativeTheme, type Rectangle, screen } from 'electron'
import { nextZoom, smallestHeight, THEMES, type Theme } from '../shared/appearance.ts'
import { QUICK_ASK_KEYS, type QuickAskKeys } from '../shared/general.ts'

interface State {
  readonly theme: Theme
  /** 1 is the normal size. An older build may have left one that isn't in `ZOOMS`. */
  readonly zoom: number
  readonly bounds: Rectangle | null
  readonly maximised: boolean
  /** The other two are then those of the window that ⌃⌘F leads back to. */
  readonly fullScreen: boolean
  readonly quickAsk: QuickAskKeys | null
  readonly stayAwake: boolean
}
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null
const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

/** Whatever can't be read has its default. */
const parse = (text: string): State => {
  let read: unknown = null
  try {
    read = JSON.parse(text)
  } catch {}
  const { bounds, fullScreen, maximised, quickAsk, stayAwake, theme, zoom } = isRecord(read) ? read : {}
  const { height, width, x, y } = isRecord(bounds) ? bounds : {}
  return {
    theme: THEMES.find((known) => known === theme) ?? 'system',
    zoom: isNumber(zoom) ? Math.min(3, Math.max(0.5, zoom)) : 1,
    bounds: isNumber(x) && isNumber(y) && isNumber(width) && isNumber(height) ? { x, y, width, height } : null,
    maximised: maximised === true,
    fullScreen: fullScreen === true,
    quickAsk: QUICK_ASK_KEYS.find((known) => known === quickAsk) ?? null,
    stayAwake: stayAwake !== false,
  }
}

/** Whether enough of it is on a screen to grab it. The screen it was on may be gone. */
const isInSight = ({ width, x, y }: Rectangle) =>
  screen.getAllDisplays().some(({ workArea: area }) => {
    const visible = Math.min(x + width, area.x + area.width) - Math.max(x, area.x)
    return visible >= 100 && y >= area.y && y <= area.y + area.height - 50
  })

/** Keeps the window as high as its text needs, where the screen has room for that. */
const fit = (window: BrowserWindow, zoom: number) => {
  const { x, y, width, height } = window.getBounds()
  const area = screen.getDisplayMatching({ x, y, width, height }).workArea
  const least = Math.min(smallestHeight(zoom), area.height)
  window.setMinimumSize(640, least)
  if (height < least && !window.isFullScreen())
    window.setBounds({ x, y: Math.min(y, area.y + area.height - least), width, height: least })
}

/**
 * How the window looks and where it is, over restarts. A file of the main process, not a preference in the database:
 * it has to be known before there is a window, or that would open in the wrong place and colour.
 */
export const makeWindowState = () => {
  const file = join(app.getPath('userData'), 'window.json')
  let state = parse('')
  try {
    state = parse(readFileSync(file, 'utf8'))
  } catch {}
  nativeTheme.themeSource = state.theme

  const change = (changes: Partial<State>) => {
    state = { ...state, ...changes }
    try {
      writeFileSync(file, JSON.stringify(state))
    } catch (error) {
      console.error('the window is not remembered', error)
    }
  }
  const setZoom = (window: BrowserWindow, zoom: number) => {
    window.webContents.setZoomFactor(zoom)
    fit(window, zoom)
    change({ zoom })
  }
  return {
    options: () => ({
      ...(state.bounds && isInSight(state.bounds) ? state.bounds : {}),
    }),
    /** Until the page has drawn anything. */
    background: () => (nativeTheme.shouldUseDarkColors ? '#1b1b1d' : '#ffffff'),
    /** Follows a window that has just been made. `isClosing`: when it leaves full screen, the user didn't ask for that. */
    track: (window: BrowserWindow, isClosing: () => boolean) => {
      fit(window, state.zoom)
      if (state.maximised) window.maximize()
      if (state.fullScreen) window.setFullScreen(true)
      window.webContents.on('did-finish-load', () => window.webContents.setZoomFactor(state.zoom))
      let timer: NodeJS.Timeout | undefined
      const later = () => {
        clearTimeout(timer)
        timer = setTimeout(() => {
          if (!window.isDestroyed() && !window.isFullScreen())
            change({ bounds: window.getNormalBounds(), maximised: window.isMaximized() })
        }, 300)
      }
      window.on('resize', later)
      window.on('move', later)
      window.on('enter-full-screen', () => change({ fullScreen: true }))
      window.on('leave-full-screen', () => {
        if (isClosing()) return
        change({ fullScreen: false })
        // The size it gets back is from before, maybe with smaller text.
        fit(window, state.zoom)
      })
    },
    size: () => state.zoom,
    theme: () => state.theme,
    setTheme: (theme: Theme) => {
      nativeTheme.themeSource = theme
      change({ theme })
    },
    /** The shortcut for quick ask. Kept here because it has to work without the backend. */
    quickAsk: () => state.quickAsk,
    setQuickAsk: (quickAsk: QuickAskKeys | null) => change({ quickAsk }),
    stayAwake: () => state.stayAwake,
    setStayAwake: (stayAwake: boolean) => change({ stayAwake }),
    /** `by`: steps up or down, or 0 for the normal size. */
    zoom: (window: BrowserWindow, by: -1 | 0 | 1) => setZoom(window, nextZoom(state.zoom, by)),
  }
}
