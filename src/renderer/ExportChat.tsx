import { useAtom, useAtomValue } from '@effect/atom-react'
import { AsyncResult, Atom } from 'effect/reactivity'
import { useState } from 'react'
import type { Thread, ThreadId } from '../shared/domain.ts'
import { toMarkdown } from '../shared/markdown.ts'
import { transcriptAtom } from './backend.ts'
import { shorten } from './files/links.ts'
import { folderAtom } from './files/state.ts'
import { Switch } from './Switch.tsx'
import { placeOf, saved } from './ui.ts'
import { useModal } from './useModal.ts'

/** The chat that the user is asked about. */
export const exportedAtom = Atom.make<ThreadId | null>(null).pipe(Atom.keepAlive)
const fullAtom = saved('export-full', false)

export const ExportChat = ({ onClose, thread }: { readonly thread: Thread; readonly onClose: () => void }) => {
  const { close, dialog } = useModal(onClose)
  const result = useAtomValue(transcriptAtom(thread.id))
  const folder = useAtomValue(folderAtom(placeOf(thread.projectId, thread.id)))
  const [full, setFull] = useAtom(fullAtom)
  const [busy, setBusy] = useState(false)
  const transcript = AsyncResult.isSuccess(result) ? result.value : null
  const give = async (to: (text: string) => Promise<boolean>) => {
    if (transcript === null) return
    setBusy(true)
    const text = toMarkdown(
      { title: thread.title, items: transcript.items },
      { full, shorten: (text) => shorten(folder, text) },
    )
    if (await to(text)) close()
    else setBusy(false)
  }
  const isReady = transcript !== null && !busy
  return (
    <dialog
      {...dialog}
      aria-label="Export this chat"
      className="mx-auto mt-[12vh] w-[min(24rem,90vw)] rounded-xl border border-line bg-panel p-0 text-text shadow-2xl backdrop:bg-black/20"
      onPointerDown={(event) => event.target === event.currentTarget && close()}
    >
      <div className="space-y-4 p-4">
        <h2 className="truncate font-semibold">Export “{thread.title}”</h2>
        <div className="flex text-muted">
          <Switch
            label="Full output"
            title="All that commands and tools gave back, every diff, and the reasoning"
            checked={full}
            disabled={false}
            onChange={setFull}
          />
        </div>
        {AsyncResult.isFailure(result) && <p className="text-bad">Could not load this chat. Restart the app.</p>}
        <div className="flex justify-end gap-2">
          <button
            type="button"
            disabled={!isReady}
            className="rounded border border-line px-3 py-1 hover:bg-line/60 disabled:opacity-50"
            onClick={() => give((text) => window.bridge.copy(text).then(() => true))}
          >
            Copy
          </button>
          <button
            type="button"
            disabled={!isReady}
            className="rounded bg-accent px-3 py-1 text-bg disabled:opacity-40"
            onClick={() => give((text) => window.bridge.saveMarkdown(thread.title, text))}
          >
            Save…
          </button>
        </div>
      </div>
    </dialog>
  )
}
