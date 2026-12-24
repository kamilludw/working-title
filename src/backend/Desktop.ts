import { Context, Effect, Layer } from 'effect'
import { Rejected } from '../shared/rejected.ts'

/** What only Electron's main process can do. */
export interface DesktopRequest {
  readonly id: number
  readonly action: 'trash' | 'reveal' | 'open'
  /** Absolute, and checked. */
  readonly path: string
}
export interface DesktopReply {
  readonly id: number
  readonly error: string | null
}

/** Asked from here and not from the window, because only the backend knows which paths are fine. */
export class Desktop extends Context.Service<
  Desktop,
  { readonly [Action in DesktopRequest['action']]: (path: string) => Effect.Effect<void, Rejected> }
>()('hearthside/backend/Desktop') {
  static readonly layer = Layer.sync(Desktop, () => {
    const waiting = new Map<number, (reply: DesktopReply) => void>()
    let last = 0
    process.parentPort.on('message', ({ data }) => {
      if (typeof data === 'object' && data !== null && 'id' in data) waiting.get(data.id)?.(data)
    })
    const ask = (action: DesktopRequest['action']) => (path: string) =>
      Effect.callback<void, Rejected>((resume) => {
        const id = ++last
        waiting.set(id, ({ error }) => {
          waiting.delete(id)
          resume(error === null ? Effect.void : new Rejected({ message: error }))
        })
        process.parentPort.postMessage({ id, action, path } satisfies DesktopRequest)
      })
    return Desktop.of({ trash: ask('trash'), reveal: ask('reveal'), open: ask('open') })
  })
}
