import { type Session, session, WebContentsView, type WebPreferences } from 'electron'
import { isLocalPage, type Problem } from '../shared/preview.ts'

/** What Chromium says when there is no server: refused, no such name, unreachable, too slow. */
export const NOTHING_LISTENS = [-102, -105, -109, -118]
/** What it says of a load that something else replaced. */
export const ABORTED = -3

interface Owner {
  readonly report: (kind: Problem['kind'], text: string) => void
  /** The page itself wanted to go to an address that isn't of this computer. It stays where it is. */
  readonly leave: (url: string) => void
}

/** By the id of their contents. */
const owners = new Map<number, Owner>()
const report = (contents: number | undefined, kind: Problem['kind'], text: string) =>
  owners.get(contents ?? -1)?.report(kind, text)

let own: Session | null = null
const sessionOfPages = () => {
  if (own) return own
  // Kept between runs, so that the user stays signed in to their own app.
  own = session.fromPartition('persist:preview')
  own.setPermissionRequestHandler((_, __, allow) => allow(false))
  own.setPermissionCheckHandler(() => false)
  own.setDevicePermissionHandler(() => false)
  own.on('will-download', (event, item, contents) => {
    event.preventDefault()
    report(contents?.id, 'warning', `Downloads only work in the browser: ${item.getURL()}`)
  })
  // The page's own navigations are stopped before this. It is here for whatever they miss. The developer tools are a
  // page of the same session.
  own.webRequest.onBeforeRequest({ urls: ['<all_urls>'], types: ['mainFrame'] }, ({ url }, answer) =>
    answer({ cancel: !isLocalPage(url) && !url.startsWith('devtools://') }),
  )
  own.webRequest.onCompleted(({ method, statusCode, url, webContentsId }) => {
    if (statusCode >= 400) report(webContentsId, 'request', `${method} ${url} ${statusCode}`)
  })
  own.webRequest.onErrorOccurred(({ error, method, resourceType, url, webContentsId }) => {
    if (error !== 'net::ERR_ABORTED' && resourceType !== 'mainFrame')
      report(webContentsId, 'request', `${method} ${url} ${error.replace('net::', '')}`)
  })
  return own
}

/**
 * A view for pages that this computer serves to itself. What it loads is untrusted: a dev server also runs what others
 * wrote. So only addresses of this computer load as the page itself, checked here for every navigation and redirect, or
 * the app would be a browser without a browser's protections.
 */
export const makeLocalPage = (owner: Owner, preferences: WebPreferences) => {
  const view = new WebContentsView({
    webPreferences: {
      ...preferences,
      session: sessionOfPages(),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      // The user may be writing a message.
      focusOnNavigation: false,
    },
  })
  const contents = view.webContents
  const { id } = contents
  owners.set(id, owner)
  contents.once('destroyed', () => owners.delete(id))

  const keepLocal = (event: { preventDefault: () => void; url: string; isMainFrame: boolean }) => {
    if (!event.isMainFrame || isLocalPage(event.url)) return
    event.preventDefault()
    owner.leave(event.url)
  }
  contents.on('will-navigate', keepLocal)
  contents.on('will-redirect', keepLocal)
  contents.setWindowOpenHandler(({ url }) => {
    if (isLocalPage(url)) void contents.loadURL(url).catch(() => {})
    else owner.leave(url)
    return { action: 'deny' }
  })
  // Or a page could refuse to be left, and nothing would say so.
  contents.on('will-prevent-unload', (event) => event.preventDefault())
  // Electron would send the first one in the user's keychain to whoever asks.
  contents.on('select-client-certificate', (event, _, __, answer) => {
    event.preventDefault()
    ;(answer as () => void)()
  })
  contents.on('console-message', ({ level, lineNumber, message, sourceId }) => {
    if (level !== 'error' && level !== 'warning') return
    // Failed requests are reported with more than that. The other is Electron's, and not in the packaged app.
    if (/^Failed to load resource:|^(?:%c)?Electron Security Warning/.test(message)) return
    owner.report(level, sourceId === '' ? message : `${message}\n${sourceId}:${lineNumber}`)
  })
  return view
}
