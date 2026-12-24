import { connect } from 'node:net'
import {
  type BrowserWindow,
  type Debugger,
  type Input,
  type IpcMainInvokeEvent,
  ipcMain,
  type Rectangle,
  shell,
  type WebContentsView,
} from 'electron'
import { isForPage, type Shortcuts } from '../shared/commands.ts'
import {
  isLocalPage,
  type PickedElement,
  type PreviewAction,
  type PreviewPlace,
  type PreviewState,
  portOf,
  shorten,
  VIEWPORTS,
  withProblem,
} from '../shared/preview.ts'
import { isShortcut, type KeyPress } from '../shared/shortcuts.ts'
import { describeElement } from './describeElement.ts'
import { ABORTED, makeLocalPage, NOTHING_LISTENS } from './localPage.ts'

const RETRY = 1_000
const HTML_LENGTH = 2_000
/** Around a picked element in its picture, in pixels. */
const MARGIN = 12
/** A dialog must not wait any longer for the page to be hidden, in milliseconds. */
const HIDE_WITHIN = 400

const isListening = (address: string) =>
  new Promise<boolean>((resolve) => {
    const { hostname } = new URL(address)
    // Browsers know that these are this computer. The system may not.
    const host = hostname.endsWith('.localhost') ? 'localhost' : hostname.replace(/^\[|\]$/g, '')
    const socket = connect({ host, port: portOf(address), timeout: RETRY })
    const done = (listening: boolean) => {
      socket.destroy()
      resolve(listening)
    }
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
    socket.once('timeout', () => done(false))
  })

let lastOpened = 0
/** In the user's browser. Not more than one a second: a page can ask for it without a click. */
const openOutside = (url: string) => {
  if (!/^https?:\/\//.test(url) || Date.now() - lastOpened < 1_000) return
  lastOpened = Date.now()
  void shell.openExternal(url)
}

interface Page {
  readonly view: WebContentsView
}

/**
 * The page of a dev server, next to a chat. It is a `WebContentsView` and not an `<iframe>` or `<webview>`: those would
 * have to be allowed in our own page's CSP, and `<webview>` in its preferences too. This way the page is in another
 * process and session, without a preload, and our page only ever says where on the screen it goes. What isn't of this
 * computer opens in the user's browser.
 */
export const makePreview = (app: {
  readonly window: () => BrowserWindow | null
  readonly isOurs: (event: IpcMainInvokeEvent) => boolean
  /** Of the app's commands, also while the page has the focus. */
  readonly shortcuts: () => Shortcuts
}) => {
  let current: Page | null = null
  let place: PreviewPlace | null = null
  /** Whether nothing of the window is over it. */
  let uncovered = false
  let state: PreviewState | null = null
  let retry: ReturnType<typeof setTimeout> | undefined
  let news: ReturnType<typeof setTimeout> | undefined
  let stopPicking: (() => void) | null = null

  const change = (next: Partial<PreviewState>) => {
    if (state === null) return
    state = { ...state, ...next }
    arrange()
    // A page can log faster than the window can show.
    if (news) return
    news = setTimeout(() => {
      news = undefined
      if (state) app.window()?.webContents.send('preview-state', state)
    }, 50)
  }

  /** How wide the view is, in the window's own pixels. */
  const widthOf = ({ viewport, width }: PreviewPlace) =>
    Math.round(Math.min(width, VIEWPORTS[viewport].width ?? width) * (app.window()?.webContents.getZoomFactor() ?? 1))
  const scaleOf = (at: PreviewPlace) => {
    const [wanted, width] = [VIEWPORTS[at.viewport].width, widthOf(at)]
    // A little less than it could be, or rounding would leave the page a pixel short of its breakpoint.
    return wanted === null || wanted === width ? 1 : width / (wanted + 0.5)
  }
  /** Puts the view where it belongs. A viewport wider than the panel is made smaller, not cut off. */
  const arrange = () => {
    const window = app.window()
    if (!current || !window || !state) return
    const shown = uncovered && place !== null && place.width >= 1 && state.shown && state.failure === null
    if (place !== null && shown) {
      const zoom = window.webContents.getZoomFactor()
      const width = widthOf(place)
      current.view.setBounds({
        x: Math.round(place.x * zoom + (place.width * zoom - width) / 2),
        y: Math.round(place.y * zoom),
        width,
        height: Math.round(place.height * zoom),
      })
    }
    if (!shown && current.view.webContents.isFocused()) window.webContents.focus()
    current.view.setVisible(shown)
  }
  const applyScale = () => {
    if (current && place) current.view.webContents.setZoomFactor(scaleOf(place))
  }

  const reload = () => {
    clearTimeout(retry)
    current?.view.webContents.reload()
  }
  /** Loads the page as soon as its server is there. */
  const waitForServer = () => {
    clearTimeout(retry)
    const waiting = current
    retry = setTimeout(async () => {
      const listening = state !== null && (await isListening(state.url))
      if (current !== waiting || state?.failure?._tag !== 'NothingListens') return
      if (listening) reload()
      else waitForServer()
    }, RETRY)
  }

  const onKey = (event: { preventDefault: () => void }, input: Input) => {
    const contents = current?.view.webContents
    const window = app.window()
    if (input.type !== 'keyDown' || !contents || !window) return
    const press: KeyPress = {
      key: input.key,
      code: input.code,
      metaKey: input.meta,
      ctrlKey: input.control,
      altKey: input.alt,
      shiftKey: input.shift,
      repeat: input.isAutoRepeat,
    }
    if (input.key === 'Escape' && stopPicking) stopPicking()
    // The menu's own ⌘R would reload the whole window.
    else if (['⌘R', app.shortcuts()['reload-preview']].some((keys) => isShortcut(press, keys))) reload()
    else if (isForPage(press, app.shortcuts())) {
      // What it opens needs the keyboard.
      window.webContents.focus()
      window.webContents.send('preview-key', press)
    } else return
    event.preventDefault()
  }

  const makePage = (): Page => {
    const view = makeLocalPage(
      {
        report: (kind, text) => {
          if (state && current === page) change({ problems: withProblem(state.problems, kind, text) })
        },
        leave: openOutside,
      },
      { safeDialogs: true },
    )
    const contents = view.webContents
    const page: Page = { view }
    /** Ignores what a closed page still says. */
    const update = (next: () => Partial<PreviewState>) => {
      if (current === page && !contents.isDestroyed()) change(next())
    }
    const history = () => ({
      canGoBack: contents.navigationHistory.canGoBack(),
      canGoForward: contents.navigationHistory.canGoForward(),
    })

    contents.on('before-input-event', onKey)

    contents.on('did-start-navigation', ({ isMainFrame, isSameDocument }) => {
      if (isMainFrame && !isSameDocument) update(() => ({ problems: [] }))
    })
    contents.on('did-start-loading', () => update(() => ({ loading: true })))
    contents.on('did-stop-loading', () =>
      update(() => ({
        loading: false,
        ...history(),
        // It led elsewhere or to a download, so what was there stays.
        ...(state?.failure === null &&
          (state.shown
            ? { url: contents.getURL() }
            : { failure: { _tag: 'Failed', why: 'No page here. It may have opened in the browser.' } })),
      })),
    )
    contents.on('did-navigate', (_, url) => {
      update(() => ({ url, shown: true, failure: null, ...history() }))
      applyScale()
    })
    contents.on('did-navigate-in-page', (_, url, isMainFrame) => {
      if (isMainFrame) update(() => ({ url, ...history() }))
    })
    contents.on('did-fail-load', (_, code, description, url, isMainFrame) => {
      if (!isMainFrame || code === ABORTED) return
      const nothing = NOTHING_LISTENS.includes(code)
      update(() => ({
        url,
        failure: nothing ? { _tag: 'NothingListens' } : { _tag: 'Failed', why: description || `Error ${code}` },
        ...history(),
      }))
      if (nothing && current === page) waitForServer()
    })
    contents.on('render-process-gone', () => update(() => ({ failure: { _tag: 'Failed', why: 'The page crashed' } })))
    return page
  }

  const close = () => {
    stopPicking?.()
    clearTimeout(retry)
    const closed = current
    current = null
    state = null
    uncovered = false
    if (!closed) return
    const window = app.window()
    if (window && !window.isDestroyed()) {
      if (closed.view.webContents.isFocused()) window.webContents.focus()
      window.contentView.removeChildView(closed.view)
    }
    closed.view.webContents.close()
  }

  const open = (visit: string, url: string) => {
    const window = app.window()
    if (!window || !isLocalPage(url)) return
    clearTimeout(retry)
    const before = state
    state = {
      visit,
      url,
      loading: true,
      shown: before?.shown === true && before.failure === null,
      canGoBack: false,
      canGoForward: false,
      failure: null,
      problems: [],
    }
    if (!current) {
      current = makePage()
      current.view.setVisible(false)
      window.contentView.addChildView(current.view)
    }
    change({})
    void current.view.webContents.loadURL(url).catch(() => {})
  }

  /** Hides it, and resolves to a picture of it to show meanwhile. */
  const cover = async () => {
    const covered = current
    if (!covered?.view.getVisible()) {
      uncovered = false
      return null
    }
    uncovered = false
    const captured = covered.view.webContents.capturePage().catch(() => null)
    await Promise.race([captured, new Promise((resolve) => setTimeout(resolve, HIDE_WITHIN))])
    // It may be needed again by now.
    if (current === covered && !uncovered) arrange()
    const still = await captured
    return still === null || still.isEmpty() ? null : `data:image/jpeg;base64,${still.toJPEG(80).toString('base64')}`
  }

  const picture = async (page: Page, area?: Rectangle) => {
    const image = await page.view.webContents.capturePage(area)
    return image.isEmpty() ? null : new Uint8Array(image.toPNG())
  }

  const nodeUnderClick = (devTools: Debugger) =>
    new Promise<number | null>((resolve) => {
      const onMessage = (_: unknown, method: string, { backendNodeId }: { backendNodeId: number }) => {
        if (method === 'Overlay.inspectNodeRequested') done(backendNodeId)
      }
      const onDetach = () => done(null)
      const done = (node: number | null) => {
        devTools.off('message', onMessage)
        devTools.off('detach', onDetach)
        resolve(node)
      }
      devTools.on('message', onMessage)
      devTools.on('detach', onDetach)
    })

  /** Lets the user click an element. Chromium's own inspector draws the outline, so the page doesn't get the click. */
  const pick = async (): Promise<PickedElement | null> => {
    const page = current
    if (!page || !state || stopPicking) return null
    const contents = page.view.webContents
    const devTools = contents.debugger
    const { url } = state
    try {
      devTools.attach('1.3')
      // This also ends every command that waits for an answer: the page may never give one.
      stopPicking = () => devTools.detach()
      const clicked = nodeUnderClick(devTools)
      await devTools.sendCommand('DOM.enable')
      await devTools.sendCommand('Overlay.enable')
      await devTools.sendCommand('Overlay.setInspectMode', {
        mode: 'searchForNode',
        highlightConfig: {
          showInfo: true,
          showAccessibilityInfo: false,
          contentColor: { r: 80, g: 140, b: 255, a: 0.25 },
          borderColor: { r: 80, g: 140, b: 255, a: 0.9 },
        },
      })
      contents.focus()
      const backendNodeId = await clicked
      if (backendNodeId === null) return null
      await devTools.sendCommand('Overlay.setInspectMode', { mode: 'none', highlightConfig: {} })
      await devTools.sendCommand('Overlay.hideHighlight')
      const { object } = await devTools.sendCommand('DOM.resolveNode', { backendNodeId })
      const { result } = await devTools.sendCommand('Runtime.callFunctionOn', {
        objectId: object.objectId,
        functionDeclaration: describeElement.toString(),
        awaitPromise: true,
        returnByValue: true,
      })
      const { model } = await devTools.sendCommand('DOM.getBoxModel', { backendNodeId })
      const said = (result.value ?? {}) as Record<string, unknown>
      return {
        url,
        selector: shorten(said.selector ?? '', 500),
        html: shorten(said.html ?? '', HTML_LENGTH),
        components: Array.isArray(said.components) ? said.components.slice(0, 3).map((name) => shorten(name, 100)) : [],
        source: said.source == null ? null : shorten(said.source, 300),
        image: await picture(page, areaOf(page, model.border)),
      }
    } catch (error) {
      // The user stopped, or the page went away.
      if (contents.isDestroyed() || !devTools.isAttached()) return null
      throw error
    } finally {
      stopPicking = null
      if (!contents.isDestroyed() && devTools.isAttached()) devTools.detach()
      app.window()?.webContents.focus()
    }
  }
  /** What is visible of an element, given its corners, with some of what is around it. */
  const areaOf = ({ view }: Page, corners: ReadonlyArray<number>): Rectangle => {
    const zoom = view.webContents.getZoomFactor()
    const { height, width } = view.getBounds()
    const along = (axis: 0 | 1, size: number) => {
      const all = corners.filter((_, at) => at % 2 === axis).map((corner) => corner * zoom)
      const from = Math.max(0, Math.floor(Math.min(...all)) - MARGIN)
      return { from, size: Math.max(1, Math.min(size, Math.ceil(Math.max(...all)) + MARGIN) - from) }
    }
    const [x, y] = [along(0, width), along(1, height)]
    return { x: x.from, y: y.from, width: x.size, height: y.size }
  }

  const ACTIONS: Record<PreviewAction, () => void> = {
    back: () => current?.view.webContents.navigationHistory.goBack(),
    forward: () => current?.view.webContents.navigationHistory.goForward(),
    reload,
    devTools: () => {
      const contents = current?.view.webContents
      if (contents?.isDevToolsOpened()) contents.closeDevTools()
      else contents?.openDevTools({ mode: 'detach' })
    },
    browser: () => state && void shell.openExternal(state.url),
    clear: () => change({ problems: [] }),
    stopPicking: () => stopPicking?.(),
    close,
  }

  ipcMain.handle('preview-open', (event, visit: string, url: string) => {
    if (app.isOurs(event)) open(visit, url)
  })
  ipcMain.handle('preview-place', (event, next: PreviewPlace) => {
    if (!app.isOurs(event) || !Object.hasOwn(VIEWPORTS, next.viewport)) return
    const rescaled = place === null || scaleOf(place) !== scaleOf(next)
    place = next
    uncovered = true
    arrange()
    if (rescaled) applyScale()
  })
  ipcMain.handle('preview-cover', (event) => (app.isOurs(event) ? cover() : null))
  ipcMain.handle('preview-do', (event, action: PreviewAction) => {
    if (app.isOurs(event) && Object.hasOwn(ACTIONS, action)) ACTIONS[action]()
  })
  ipcMain.handle('preview-pick', (event) => (app.isOurs(event) ? pick() : null))
  ipcMain.handle('preview-screenshot', (event) => (app.isOurs(event) && current ? picture(current) : null))

  return { close }
}
