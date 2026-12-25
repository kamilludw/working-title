import { useState } from 'react'

/** Shown in place of everything: without the backend nothing in the window works. */
export const BackendStopped = ({ diskFull }: { readonly diskFull: boolean }) => {
  const [restarting, setRestarting] = useState(false)
  return (
    <main className="drag flex h-full flex-col items-center justify-center gap-4">
      <div role="alert" className="text-center">
        <h1 className="font-semibold">Hearthside’s background process stopped</h1>
        <p className="text-muted">
          {diskFull ? 'The disk is full. Free some space, then try again.' : 'Agents and terminals stopped with it.'}
        </p>
      </div>
      <div className="flex gap-2">
        <button
          type="button"
          // biome-ignore lint/a11y/noAutofocus: there is nothing else to do here.
          autoFocus
          disabled={restarting}
          className="rounded bg-accent px-3 py-1 text-bg disabled:opacity-50"
          onClick={() => {
            setRestarting(true)
            void window.bridge.restartBackend()
          }}
        >
          Restart
        </button>
        <button
          type="button"
          className="rounded border border-line px-3 py-1 hover:bg-panel"
          onClick={() => window.bridge.showLog()}
        >
          Show log in Finder
        </button>
      </div>
    </main>
  )
}
