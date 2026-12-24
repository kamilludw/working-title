import { useAtom, useAtomSet, useAtomValue } from '@effect/atom-react'
import { type ReactNode, useEffect, useState } from 'react'
import type { Place, ThreadId } from '../shared/domain.ts'
import { PORTS } from '../shared/ports.ts'
import { localAddress, type PreviewState, type Problem, portOf, VIEWPORTS, type Viewport } from '../shared/preview.ts'
import type { Server } from '../shared/rpc/terminal.ts'
import { errorAtom } from './call.ts'
import { appCommands, declareCommands, useAppCommands } from './commands.ts'
import { folderAtom } from './files/state.ts'
import { Icon, IconButton, type IconName } from './Icon.tsx'
import { usePorts } from './Ports.tsx'
import { AgentAt } from './preview/AgentAt.tsx'
import { PageFrame } from './preview/PageFrame.tsx'
import {
  addressAtom,
  consoleAtom,
  useAddToChat,
  useRestarts,
  useServers,
  useVisit,
  viewportAtom,
  visitsAtom,
} from './preview/state.ts'
import { askAboutElement, askAboutProblems } from './preview/text.ts'
import { commandsOpenAtom } from './terminal/state.ts'
import { placeOf } from './ui.ts'

const { preview } = window.bridge

/** Shows the place's address in the page, and what the main process says of it. Null until it says something. */
const usePage = (place: Place) => {
  const [address, setAddress] = useAtom(addressAtom(place))
  const visits = useAtomValue(visitsAtom)
  const [state, setState] = useState<PreviewState | null>(null)
  const visit = `${place.projectId} ${place.threadId} ${visits}`
  const isOpen = address !== null

  useEffect(() => {
    if (address === null) return
    const shortcuts = appCommands().flatMap(({ keys, when }) => (keys && when?.() !== false ? [keys] : []))
    void preview.open(visit, address, shortcuts)
    // Not whenever the address changes: the page itself does that too.
  }, [visit, isOpen])
  useEffect(
    () =>
      preview.onState((next) => {
        // Of the page before this one.
        if (next.visit !== visit) return
        setState(next)
        setAddress(next.url)
      }),
    [visit, setAddress],
  )
  useEffect(() => () => void preview.do('close'), [])
  return { address, state: state?.visit === visit ? state : null }
}

const AddressField = ({ address, onVisit }: { readonly address: string; readonly onVisit: (to: string) => void }) => {
  const [typed, setTyped] = useState<string | null>(null)
  const setError = useAtomSet(errorAtom)
  const shown = address.replace(/^http:\/\//, '').replace(/^([^/]+)\/$/, '$1')
  return (
    <form
      className="min-w-0 flex-1"
      onSubmit={(event) => {
        event.preventDefault()
        const local = localAddress(typed ?? address)
        setError(local === null ? 'Only pages of this computer open here, such as localhost:3000.' : null)
        if (local === null) return
        onVisit(local)
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
      }}
    >
      <input
        aria-label="Address"
        placeholder="localhost:3000"
        spellCheck={false}
        className="w-full rounded border border-line bg-bg px-2 py-0.5 text-xs"
        value={typed ?? shown}
        onFocus={({ target }) => target.select()}
        onChange={({ target }) => setTyped(target.value)}
        onBlur={() => setTyped(null)}
        onKeyDown={({ currentTarget, key }) => key === 'Escape' && currentTarget.blur()}
      />
    </form>
  )
}

const VIEWPORT_ICONS: Record<Viewport, IconName> = { full: 'laptop', tablet: 'tablet', phone: 'phone' }
const NEXT_VIEWPORT = { full: 'tablet', tablet: 'phone', phone: 'full' } as const

const ViewportButton = () => {
  const [viewport, setViewport] = useAtom(viewportAtom)
  const next = NEXT_VIEWPORT[viewport]
  return (
    <IconButton
      icon={VIEWPORT_ICONS[viewport]}
      label={`Size: ${VIEWPORTS[viewport].name}`}
      title={`${VIEWPORTS[viewport].name}. Click for ${VIEWPORTS[next].name.toLowerCase()}`}
      onClick={() => setViewport(next)}
    />
  )
}

const ForAgent = ({ threadId, disabled }: { readonly threadId: ThreadId; readonly disabled: boolean }) => {
  const add = useAddToChat(threadId)
  const setError = useAtomSet(errorAtom)
  const [picking, setPicking] = useState(false)
  /** Shows for a moment that it is in the message box, which may be out of sight. */
  const [added, setAdded] = useState<'element' | 'screenshot' | null>(null)
  useEffect(() => {
    if (added === null) return
    const timer = setTimeout(setAdded, 1_500, null)
    return () => clearTimeout(timer)
  }, [added])

  const orShow = (problem: unknown) => setError(problem instanceof Error ? problem.message : String(problem))
  const pick = async () => {
    if (picking) return preview.do('stopPicking')
    setPicking(true)
    const element = await preview.pick().finally(() => setPicking(false))
    if (element === null) return
    await add({ text: askAboutElement(element), image: element.image })
    setAdded('element')
    document.querySelector<HTMLElement>('textarea[aria-label="Message"]')?.focus()
  }
  const takeScreenshot = async () => {
    const image = await preview.screenshot()
    if (image === null) return
    await add({ text: '', image })
    setAdded('screenshot')
  }
  useEffect(() => {
    if (!picking) return
    const onKeyDown = ({ key }: KeyboardEvent) => key === 'Escape' && void preview.do('stopPicking')
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [picking])

  return (
    <>
      <IconButton
        icon={added === 'element' ? 'check' : 'pick'}
        label="Pick element"
        title="Pick an element for the chat"
        aria-pressed={picking}
        disabled={disabled}
        onClick={() => void pick().catch(orShow)}
      />
      <IconButton
        icon={added === 'screenshot' ? 'check' : 'camera'}
        label="Screenshot"
        title="Screenshot for the chat"
        disabled={disabled}
        onClick={() => void takeScreenshot().catch(orShow)}
      />
    </>
  )
}

const SendProblems = (props: {
  readonly threadId: ThreadId
  readonly url: string
  readonly problems: ReadonlyArray<Problem>
}) => {
  const add = useAddToChat(props.threadId)
  return (
    <button
      type="button"
      className="rounded px-2 py-1 text-xs text-muted hover:text-text"
      onClick={() => void add({ text: askAboutProblems(props.url, props.problems), image: null })}
    >
      Send to chat
    </button>
  )
}

const Console = ({ place, state }: { readonly place: Place; readonly state: PreviewState }) => {
  const { problems, url } = state
  return (
    <section aria-label="Console" className="flex h-[35%] shrink-0 flex-col border-t border-line">
      <header className="flex h-9 shrink-0 items-center border-b border-line pr-3 pl-5">
        <h3 className="flex-1 text-xs font-semibold">Console</h3>
        {problems.length > 0 && (
          <>
            {place.threadId !== null && <SendProblems threadId={place.threadId} url={url} problems={problems} />}
            <IconButton icon="trash" label="Clear the console" onClick={() => void preview.do('clear')} />
          </>
        )}
      </header>
      {problems.length === 0 ? (
        <p className="px-5 py-3 text-xs text-muted">No errors or warnings.</p>
      ) : (
        <ol className="min-h-0 flex-1 overflow-y-auto font-mono text-xs">
          {problems.map(({ kind, text, times }, at) => (
            <li key={at} className="flex gap-2 border-b border-line px-5 py-1.5">
              <Icon name="alert" className={`mt-0.5 ${kind === 'warning' ? 'text-warn' : 'text-bad'}`} />
              <span className="sr-only">{kind}</span>
              <span className="min-w-0 flex-1 whitespace-pre-wrap wrap-anywhere">{text}</span>
              {times > 1 && <span className="text-muted">×{times}</span>}
            </li>
          ))}
        </ol>
      )}
    </section>
  )
}

const Servers = (props: {
  readonly servers: ReadonlyArray<Server>
  readonly port: number | null
  readonly onVisit: (to: string) => void
}) => (
  <fieldset aria-label="Servers" className="flex flex-wrap gap-1">
    {props.servers.map(({ name, port }) => (
      <button
        key={port}
        type="button"
        aria-pressed={port === props.port}
        className="rounded px-2 py-0.5 text-xs text-muted hover:text-text aria-pressed:bg-line aria-pressed:text-text"
        onClick={() => props.onVisit(`http://localhost:${port}/`)}
      >
        {port} <span className="text-muted">{name}</span>
      </button>
    ))}
  </fieldset>
)

const Quiet = ({ children }: { readonly children: ReactNode }) => (
  <div role="status" className="grid min-h-0 flex-1 place-content-center justify-items-center gap-2 px-5 text-center">
    {children}
  </div>
)
const NothingListens = ({ where }: { readonly where: string }) => {
  const setChoosing = useAtomSet(commandsOpenAtom)
  return (
    <Quiet>
      <p className="text-muted">Nothing is listening{where}</p>
      <button
        type="button"
        className="flex items-center gap-1.5 text-muted hover:text-text"
        onClick={() => setChoosing(true)}
      >
        <Icon name="play" />
        Run a project command
      </button>
    </Quiet>
  )
}

const COMMANDS = declareCommands('App', { 'reload-preview': { title: 'Reload the preview', keys: '⌘R' } })

const Preview = ({ place }: { readonly place: Place }) => {
  const { address, state } = usePage(place)
  const visit = useVisit(place)
  const servers = useServers(place)
  const [console, setConsole] = useAtom(consoleAtom)
  useRestarts(servers, address)
  // Or the menu's own ⌘R would reload the whole window.
  useAppCommands([{ ...COMMANDS['reload-preview'], run: () => void preview.do('reload') }])

  const own = usePorts(place.projectId)[useAtomValue(folderAtom(place))]
  const [first] = servers ?? []
  // Its worktree's, or else the only one.
  const best =
    servers?.find(({ port }) => own !== undefined && port >= own && port < own + PORTS.each) ??
    (servers?.length === 1 ? first : undefined)
  useEffect(() => {
    if (address === null && best) visit(`http://localhost:${best.port}/`)
  }, [address, best?.port])

  const port = address === null ? null : portOf(address)
  const failure = state?.failure ?? null
  const isShown = state?.shown === true && failure === null
  const problems = state?.problems.length ?? 0
  return (
    <>
      <div
        role="toolbar"
        aria-label="Page"
        className="flex shrink-0 items-center border-b border-line py-1 pr-3 pl-3.5"
      >
        <IconButton
          icon="arrowLeft"
          label="Back"
          disabled={!state?.canGoBack}
          onClick={() => void preview.do('back')}
        />
        <IconButton
          icon="arrowRight"
          label="Forward"
          disabled={!state?.canGoForward}
          onClick={() => void preview.do('forward')}
        />
        <IconButton
          icon="refresh"
          label="Reload"
          title="Reload ⌘R"
          disabled={state === null}
          onClick={() => void preview.do('reload')}
        />
        <AddressField address={address ?? ''} onVisit={visit} />
        <ViewportButton />
        {place.threadId !== null && <ForAgent threadId={place.threadId} disabled={!isShown} />}
        <button
          type="button"
          aria-label={problems === 0 ? 'Console' : `Console, ${problems}`}
          title="Console"
          aria-pressed={console}
          className="flex shrink-0 items-center gap-1 rounded p-1.5 text-xs leading-3.5 text-muted hover:text-text aria-pressed:bg-line aria-pressed:text-text"
          onClick={() => setConsole(!console)}
        >
          <Icon name="alert" className={problems > 0 ? 'text-bad' : ''} />
          {problems > 0 && problems}
        </button>
        <IconButton
          icon="code"
          label="Developer tools"
          title="Developer tools"
          disabled={!isShown}
          onClick={() => void preview.do('devTools')}
        />
        <IconButton
          icon="external"
          label="Open in the browser"
          title="Open in the browser"
          disabled={state === null}
          onClick={() => void preview.do('browser')}
        />
      </div>
      {place.threadId !== null && <AgentAt threadId={place.threadId} onVisit={visit} />}
      {servers?.some((server) => server.port !== port) && (address !== null || servers.length > 1) && (
        <div className="shrink-0 border-b border-line px-3 py-1">
          <Servers servers={servers} port={port} onVisit={visit} />
        </div>
      )}
      {address === null ? (
        servers?.length === 0 && <NothingListens where="" />
      ) : failure?._tag === 'NothingListens' ? (
        <NothingListens where={` on ${URL.parse(address)?.host}`} />
      ) : failure ? (
        <Quiet>
          <p className="text-muted">{failure.why}</p>
        </Quiet>
      ) : isShown ? (
        <PageFrame />
      ) : (
        <Quiet>
          <p className="text-muted">Loading…</p>
        </Quiet>
      )}
      {console && state && <Console place={place} state={state} />}
    </>
  )
}

/** A page of a server on this computer. Every chat has its own. */
export const PreviewPanel = ({ place }: { readonly place: Place }) => (
  <Preview key={`${place.projectId} ${place.threadId}`} place={placeOf(place.projectId, place.threadId)} />
)
