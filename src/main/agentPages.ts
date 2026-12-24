import { nativeImage } from 'electron'
import type { PageAction, PageAnswer, PageReply, PageRequest } from '../shared/agentPage.ts'
import { isLocalPage, type Problem, shorten, VIEWPORTS, type Viewport, withProblem } from '../shared/preview.ts'
import { inPage, type Question, quiet, type Told } from './inPage.ts'
import { ABORTED, makeLocalPage, NOTHING_LISTENS } from './localPage.ts'

const SIZES: Readonly<Record<Viewport, { readonly width: number; readonly height: number }>> = {
  full: { width: 1_280, height: 800 },
  tablet: { width: VIEWPORTS.tablet.width, height: 1_024 },
  phone: { width: VIEWPORTS.phone.width, height: 844 },
}
/** Of a picture. Agents pay some 1,000 tokens for as many. */
const MAX_PIXELS = 700_000
/** Around an element in its picture. */
const MARGIN = 16
/** Of the page's text in one answer. */
const MAX_TEXT = 12_000
/** For anything asked of a page, in milliseconds. One in an endless loop never answers. */
const ANSWERS_WITHIN = 10_000
const LOADS_WITHIN = 20_000
const NOTES = 10

const KEYS: Readonly<Record<string, readonly [code: number, text?: string]>> = {
  Enter: [13, '\r'],
  Tab: [9],
  Escape: [27],
  Backspace: [8],
  Delete: [46],
  Space: [32, ' '],
  ArrowLeft: [37],
  ArrowUp: [38],
  ArrowRight: [39],
  ArrowDown: [40],
  PageUp: [33],
  PageDown: [34],
  End: [35],
  Home: [36],
}
const HELD: Readonly<Record<string, number>> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 }

/** `Shift+Tab` or `a`, as the DevTools protocol wants it. Null for what isn't a key. */
const keyEvent = (keys: string) => {
  const [, held = '', last = ''] = /^((?:\w+\+)*)(.+)$/s.exec(keys) ?? []
  const names = held.split('+').filter(Boolean)
  if (names.some((name) => !(name in HELD))) return null
  const modifiers = names.reduce((all, name) => all | (HELD[name] ?? 0), 0)
  const named = Object.hasOwn(KEYS, last) ? KEYS[last] : undefined
  if (named) {
    const [windowsVirtualKeyCode, text] = named
    return { key: last === 'Space' ? ' ' : last, code: last, windowsVirtualKeyCode, modifiers, text }
  }
  if ([...last].length !== 1) return null
  const upper = last.toUpperCase()
  const code = /[A-Z]/.test(upper) ? `Key${upper}` : /\d/.test(upper) ? `Digit${upper}` : ''
  // With these it is a shortcut, and types nothing.
  const text = modifiers & 7 ? undefined : last
  return { key: last, code, windowsVirtualKeyCode: upper.charCodeAt(0), modifiers, text }
}

const within = <A>(work: Promise<A>, time: number, or: () => A | Promise<A>) => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<A>((resolve) => {
    timer = setTimeout(() => resolve(or()), time)
  })
  return Promise.race([work, late]).finally(() => clearTimeout(timer))
}

/**
 * The page of one chat's agent. No window has it, so nothing of it is ever on the screen or takes the keyboard. It only
 * draws because the DevTools protocol gives it a size of its own, and gets its input and pictures through that too.
 */
const makeAgentPage = async () => {
  let problems: ReadonlyArray<Problem> = []
  let notes: ReadonlyArray<string> = []
  let size: Viewport = 'full'
  let last = 0
  let isThere = false
  let gone = false
  /** Whether what is there may still finish. Some pages wait for a picture that never comes. */
  let isWorthWaiting = true
  const note = (text: string) => {
    notes = [...notes, shorten(text, 500)].slice(-NOTES)
  }

  const view = makeLocalPage(
    {
      report: (kind, text) => {
        problems = withProblem(problems, kind, text)
      },
      leave: (url) => note(`It wanted to go to ${url}, which isn’t on this computer, so it stayed.`),
    },
    // Its dialogs are answered below. Without this, the system would show them as well.
    { backgroundThrottling: false, disableDialogs: true },
  )
  const contents = view.webContents
  contents.setAudioMuted(true)
  contents.on('render-process-gone', () => {
    gone = true
  })

  contents.on('did-start-navigation', ({ isMainFrame, isSameDocument }) => {
    if (isMainFrame && !isSameDocument) isWorthWaiting = true
  })

  const devTools = contents.debugger
  const slow = () => new Error('Its server takes long to answer. Look again in a moment.')
  const stuck = () => {
    // Commands wait for the next page then, which can take a dev server minutes.
    if (contents.isWaitingForResponse()) return Promise.reject(slow())
    // Loading another page would wait for this one. The event that says it is gone comes later than the next call can.
    gone = true
    contents.forcefullyCrashRenderer()
    return Promise.reject(new Error('The page didn’t answer, so it was closed. Open it again.'))
  }
  // biome-ignore lint/suspicious/noExplicitAny: every command has an answer of its own.
  const send = (method: string, parameters: object = {}): Promise<any> =>
    within(devTools.sendCommand(method, parameters), ANSWERS_WITHIN, stuck)
  const resize = (next: Viewport) => {
    size = next
    return send('Emulation.setDeviceMetricsOverride', { ...SIZES[next], deviceScaleFactor: 1, mobile: false })
  }
  devTools.on('message', (_, method, { message, type }) => {
    if (method === 'Page.fileChooserOpened') note('It asked for a file. That only works in the user’s own preview.')
    if (method !== 'Page.javascriptDialogOpening') return
    if (type !== 'beforeunload') note(`It showed a dialog, “${message}”, and got OK as the answer.`)
    void devTools.sendCommand('Page.handleJavaScriptDialog', { accept: true }).catch(() => {})
  })
  // Commands only get an answer once there is a page.
  await contents.loadURL('about:blank')
  devTools.attach('1.3')
  await send('Page.enable')
  await send('Page.setInterceptFileChooserDialog', { enabled: true })
  // Printing would show a window of the system.
  await send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.print = () => {}' })
  await send('Emulation.setFocusEmulationEnabled', { enabled: true })
  await resize(size)

  /** Not with `executeJavaScript`: that waits until all of a page has loaded, and some never do. */
  const run = async <A>(expression: string): Promise<A> => {
    const { frameTree } = await send('Page.getFrameTree')
    const world = await send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'hearthside' })
    const { exceptionDetails, result } = await send('Runtime.evaluate', {
      expression,
      contextId: world.executionContextId,
      awaitPromise: true,
      returnByValue: true,
    })
    if (exceptionDetails) throw new Error('This page can’t be used.')
    return result.value
  }
  const ask = async (question: Question) => {
    const told = await run<Told>(`(${inPage})(${JSON.stringify(question)})`)
    if (told._tag === 'Problem') {
      if (told.quote !== undefined) note(told.quote)
      throw new Error(told.why)
    }
    return told
  }
  const find = async (ref: number | null, to: 'name' | 'show' | 'click' | 'type') => {
    const told = await ask({ _tag: 'Find', ref, to })
    if (told._tag !== 'Element') throw new Error('The page gave no answer.')
    return told
  }
  const calmDown = () =>
    run(`(${quiet})(100, 1500)`).catch((error) => {
      // Otherwise only the document went away, for the next one.
      if (gone) throw error
    })
  /** Until what was begun has come to an end, as far as that can be told. */
  const settle = async () => {
    // A click only starts to load a page a moment later.
    if (!contents.isWaitingForResponse()) await calmDown()
    if (!contents.isLoadingMainFrame()) return
    if (isWorthWaiting || contents.isWaitingForResponse())
      isWorthWaiting = await within(
        new Promise<boolean>((resolve) => contents.once('did-stop-loading', () => resolve(true))),
        LOADS_WITHIN,
        () => false,
      )
    if (contents.isWaitingForResponse()) throw slow()
    if (contents.isLoadingMainFrame()) note('It is still loading.')
    await calmDown()
  }

  const open = async (url: string) => {
    problems = []
    isThere = false
    let failure: { readonly errno: number; readonly message: string } | null = null
    const loading = contents.loadURL(url).then(
      () => true,
      (error) => {
        // It may have led elsewhere, which then loads instead.
        if (error.errno !== ABORTED) failure = error
        return true
      },
    )
    const isLoaded = await within(loading, LOADS_WITHIN, () => false)
    const failed = failure as { readonly errno: number; readonly message: string } | null
    if (failed)
      throw new Error(
        NOTHING_LISTENS.includes(failed.errno)
          ? `Nothing listens on ${URL.parse(url)?.host}. Start its server first.`
          : `It could not be opened: ${failed.message}`,
      )
    if (isLoaded && !isLocalPage(contents.getURL())) throw new Error('No page is there.')
    isThere = true
    isWorthWaiting = isLoaded
    await settle()
  }

  const press = async (keys: string) => {
    const event = keyEvent(keys)
    if (!event) throw new Error(`“${shorten(keys, 40)}” is not a key. Examples: Enter, Escape, Tab, Shift+Tab, a.`)
    if ((await find(null, 'name')).isPicker && !/^(?:Shift\+)?Tab$|^Escape$/.test(keys))
      throw new Error('Set this field with the type tool.')
    await send('Input.dispatchKeyEvent', { type: event.text === undefined ? 'rawKeyDown' : 'keyDown', ...event })
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...event, text: undefined })
    await settle()
  }
  const click = async (ref: number) => {
    const { height, isPicker, width, x, y } = await find(ref, 'click')
    if (isPicker) throw new Error('Set this field with the type tool, with the option or value as the text.')
    const at = { x: x + width / 2, y: y + height / 2 }
    const button = { ...at, button: 'left', clickCount: 1 }
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at })
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...button })
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...button })
    await settle()
  }
  const type = async (ref: number, text: string) => {
    if ((await find(ref, 'type')).isPicker) await ask({ _tag: 'Set', ref, value: text })
    // What was there is selected by now.
    else if (text === '') await press('Backspace')
    else await send('Input.insertText', { text })
    await settle()
  }

  /** A picture of the window, or of an element in it. */
  const look = async ({ ref, screen, size: wanted }: Extract<PageAction, { _tag: 'Look' }>) => {
    if (wanted !== null && wanted !== size) await resize(wanted)
    await settle()
    const told = await ask({ _tag: 'Scroll', screen: screen === null ? -1 : screen - 1 })
    const element = ref === null ? null : await find(ref, 'show')
    const { data } = await send('Page.captureScreenshot', { format: 'png' })
    const whole = nativeImage.createFromBuffer(Buffer.from(data ?? '', 'base64'))
    const { height, width } = whole.getSize()
    const area = element && {
      x: Math.max(0, Math.floor(element.x - MARGIN)),
      y: Math.max(0, Math.floor(element.y - MARGIN)),
      width: Math.ceil(element.width) + 2 * MARGIN,
      height: Math.ceil(element.height) + 2 * MARGIN,
    }
    // It can be larger than the window, or stay outside it.
    const isOut = area && (area.x >= width || area.y >= height || element.width === 0 || element.height === 0)
    if (isOut) throw new Error('It can’t be seen now.')
    if (area) {
      area.width = Math.min(area.width, width - area.x)
      area.height = Math.min(area.height, height - area.y)
    }
    const seen = area ? whole.crop(area) : whole
    const pixels = seen.getSize().width * seen.getSize().height
    const scale = Math.min(1, Math.sqrt(MAX_PIXELS / pixels))
    const small = scale === 1 ? seen : seen.resize({ width: Math.floor(seen.getSize().width * scale), quality: 'best' })
    const image = small.toJPEG(80).toString('base64')
    const { width: wide } = SIZES[size]
    const where = told._tag === 'Screen' && !element ? `Screen ${told.screen} of ${told.of}, ` : ''
    return { image, text: `${where}${wide} pixels wide` }
  }

  const read = async (from: number) => {
    await settle()
    const told = await ask({ _tag: 'Read', last })
    if (told._tag !== 'Text') return ''
    last = told.last
    const left = told.text.length - from - MAX_TEXT
    const part = told.text.slice(from, from + MAX_TEXT)
    if (left > 0) note(`${left} more characters: read on from ${from + MAX_TEXT}.`)
    return part
  }

  const act = async (action: PageAction): Promise<Partial<PageAnswer>> => {
    switch (action._tag) {
      case 'Open':
        return open(action.url).then(() => ({}))
      case 'Look':
        return look(action)
      case 'Read':
        return { text: await read(action.from) }
      case 'Describe':
        return { text: (await find(action.ref, 'name')).name }
      case 'Click':
        return click(action.ref).then(() => ({}))
      case 'Type':
        return type(action.ref, action.text).then(() => ({}))
      case 'Press':
        return press(action.key).then(() => ({}))
      case 'Console': {
        const told = problems
        problems = []
        return { problems: told }
      }
    }
  }

  return {
    /** No window has it, so without this it would be collected as garbage, and its page with it. */
    view,
    isGone: () => gone || contents.isDestroyed(),
    do: async (action: PageAction): Promise<PageReply['result']> => {
      if (action._tag !== 'Open' && !isThere) return refused('No page is open yet. Open one first.')
      const takeNotes = () => {
        const taken = notes
        notes = []
        return taken
      }
      try {
        const done = await act(action)
        return {
          answer: {
            url: contents.getURL(),
            title: shorten(contents.getTitle(), 100),
            text: '',
            // Only the name of what was described is used.
            notes: action._tag === 'Describe' ? [] : takeNotes(),
            problems: [],
            unread: problems.length,
            image: null,
            ...done,
          },
        }
      } catch (error) {
        return { error: shorten((error as Error).message, 1_000), notes: takeNotes() }
      }
    },
    close: () => contents.isDestroyed() || contents.close(),
  }
}
type AgentPage = Awaited<ReturnType<typeof makeAgentPage>>

const refused = (error: string): PageReply['result'] => ({ error, notes: [] })

/** Every chat's agent has a page of its own, apart from the one that the user sees. Only their sign-ins are shared. */
export const makeAgentPages = (reply: (reply: PageReply) => void) => {
  const pages = new Map<string, Promise<AgentPage>>()

  const close = (threadId: string) => {
    const page = pages.get(threadId)
    pages.delete(threadId)
    void page?.then((it) => it.close()).catch(() => {})
  }
  const pageOf = async (threadId: string) => {
    if (await pages.get(threadId)?.then((it) => it.isGone())) close(threadId)
    const page = pages.get(threadId) ?? makeAgentPage()
    pages.set(threadId, page)
    // Or the chat would never get another one.
    page.catch(() => pages.get(threadId) === page && pages.delete(threadId))
    return page
  }

  const receive = async (message: PageRequest) => {
    if (message._tag === 'CloseAgentPage') return close(message.threadId)
    const { action, request, threadId } = message
    const result = await (action._tag === 'Open' && !isLocalPage(action.url)
      ? refused('Only pages of this computer open here.')
      : pageOf(threadId).then(
          (page) => page.do(action),
          (error: Error) => refused(error.message),
        ))
    reply({ _tag: 'PageReply', request, result })
  }
  return {
    receive,
    closeAll: () => {
      for (const threadId of [...pages.keys()]) close(threadId)
    },
  }
}
