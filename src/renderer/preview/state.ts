import { useAtomSet, useAtomValue } from '@effect/atom-react'
import { Effect, Stream } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react'
import type { Place, ThreadId } from '../../shared/domain.ts'
import { portOf, type Viewport } from '../../shared/preview.ts'
import type { Server } from '../../shared/rpc/terminal.ts'
import { Backend } from '../backend.ts'
import { useCall } from '../call.ts'
import { readImage } from '../imageFile.ts'
import { withMore } from '../pullRequests.ts'
import { draftAtom, draftImagesAtom, panelAtom, revealAtom, saved, terminalTallAtom } from '../ui.ts'

/** Where a place's preview was last. Null when it never showed anything. */
export const addressAtom = Atom.family(({ projectId, threadId }: Place) =>
  saved<string | null>(`preview-${threadId ?? projectId}`, null),
)
/** Counts what the user opened, as opposed to where the page went by itself. */
export const visitsAtom = Atom.make(0).pipe(Atom.keepAlive)
export const viewportAtom = saved<Viewport>('preview-viewport', 'full')
export const consoleAtom = saved('preview-console', false)

export const useVisit = (place: Place) => {
  const setAddress = useAtomSet(addressAtom(place))
  const setVisits = useAtomSet(visitsAtom)
  return useCallback(
    (address: string) => {
      setVisits((count) => count + 1)
      setAddress(address)
    },
    [setAddress, setVisits],
  )
}
/** Opens the panel too. */
export const useOpenPreview = (place: Place) => {
  const visit = useVisit(place)
  const setPanel = useAtomSet(panelAtom)
  const setTall = useAtomSet(terminalTallAtom)
  return useCallback(
    (address: string) => {
      visit(address)
      setPanel('preview')
      setTall(false)
    },
    [visit, setPanel, setTall],
  )
}

const serversAtom = Atom.family((place: Place) =>
  Backend.runtime.atom(Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchServers', { place }))))),
)
const PAUSED = Atom.make(AsyncResult.initial<ReadonlyArray<Server>>())
const onVisibility = (listener: () => void) => {
  document.addEventListener('visibilitychange', listener)
  return () => document.removeEventListener('visibilitychange', listener)
}
/** The servers in a place's terminals, null until that is known. Nothing looks for them while the window is hidden. */
export const useServers = (place: Place) => {
  const visible = useSyncExternalStore(onVisibility, () => document.visibilityState === 'visible')
  const result = useAtomValue(visible ? serversAtom(place) : PAUSED)
  const known = useRef<ReadonlyArray<Server> | null>(null)
  if (AsyncResult.isSuccess(result)) known.current = result.value
  return known.current
}

/** Loads the page again when its server is another process than before, or none. */
export const useRestarts = (servers: ReadonlyArray<Server> | null, address: string | null) => {
  const known = useRef<{ readonly port: number; readonly pid: number | null } | null>(null)
  useEffect(() => {
    if (servers === null || address === null) return
    const port = portOf(address)
    const pid = servers.find((server) => server.port === port)?.pid ?? null
    const before = known.current
    known.current = { port, pid }
    if (before?.port === port && before.pid !== null && before.pid !== pid) void window.bridge.preview.do('reload')
  }, [servers, address])
}

/** Puts text and a picture in a chat's message box. */
export const useAddToChat = (threadId: ThreadId) => {
  const setDraft = useAtomSet(draftAtom(threadId))
  const setImages = useAtomSet(draftImagesAtom(threadId))
  const reveal = useAtomSet(revealAtom)
  const call = useCall()
  return async ({ image, text }: { readonly text: string; readonly image: Uint8Array<ArrayBuffer> | null }) => {
    if (text !== '') setDraft((draft) => withMore(draft, text))
    reveal(undefined)
    if (image === null) return
    const base64 = await readImage(new File([image], 'preview.png', { type: 'image/png' }))
    await call((client) =>
      client('AddImage', { threadId, base64 }).pipe(
        Effect.tap((id) => Effect.sync(() => setImages((images) => [...images, id]))),
      ),
    )
  }
}
