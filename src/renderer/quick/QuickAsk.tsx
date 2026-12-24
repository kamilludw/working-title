import { useAtom, useAtomValue } from '@effect/atom-react'
import { Effect } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { type KeyboardEvent, useEffect, useRef, useState } from 'react'
import { ProjectId, SCRATCH, type ThreadId } from '../../shared/domain.ts'
import { workspaceAtom } from '../backend.ts'
import { useCall, useError } from '../call.ts'
import { saved } from '../ui.ts'

const draftAtom = saved('quick-draft', '')
/** The one asked last. */
const projectAtom = saved<ProjectId>('quick-project', SCRATCH)

const BUTTON = 'shrink-0 rounded px-2 py-0.5 disabled:opacity-50'

export const QuickAsk = () => {
  const workspace = useAtomValue(workspaceAtom)
  const [draft, setDraft] = useAtom(draftAtom)
  const [chosen, setChosen] = useAtom(projectAtom)
  const call = useCall()
  const error = useError()
  const [asking, setAsking] = useState(false)
  const box = useRef<HTMLTextAreaElement>(null)
  // Each time it is shown, whatever had the focus before.
  useEffect(() => {
    const focus = () => box.current?.focus()
    focus()
    window.addEventListener('focus', focus)
    return () => window.removeEventListener('focus', focus)
  }, [])

  const isReady = AsyncResult.isSuccess(workspace)
  const projects = isReady ? workspace.value.projects.filter(({ id }) => id !== SCRATCH) : []
  const projectId = projects.find(({ id }) => id === chosen)?.id ?? SCRATCH
  const canAsk = isReady && !asking && draft.trim() !== ''

  const ask = async (then: 'close' | 'open') => {
    if (!canAsk) return
    setAsking(true)
    let made: ThreadId | null = null
    await call((client) =>
      Effect.gen(function* () {
        const { id: threadId } = yield* projectId === SCRATCH
          ? client('CreateScratchChat', undefined)
          : client('CreateThread', { projectId })
        yield* client('SendTurn', { threadId, message: { text: draft, images: [] }, when: 'afterTurn' }).pipe(
          // The text is still here to be sent again.
          Effect.tapError(() => Effect.ignore(client('DeleteThread', { threadId }))),
        )
        made = threadId
      }),
    )
    setAsking(false)
    if (made === null) return
    setDraft('')
    await (then === 'open' ? window.bridge.quickAsk.open(made) : window.bridge.quickAsk.close())
  }
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape') {
      event.preventDefault()
      void window.bridge.quickAsk.close()
    }
    if (event.key !== 'Enter' || event.shiftKey || event.target !== box.current) return
    event.preventDefault()
    if (!event.repeat) void ask(event.metaKey ? 'open' : 'close')
  }

  return (
    <main className="flex h-full flex-col" onKeyDown={onKeyDown}>
      <textarea
        ref={box}
        aria-label="Message"
        placeholder="Ask anything"
        readOnly={asking}
        className="min-h-0 flex-1 resize-none bg-transparent px-4 pt-3 text-base outline-none!"
        value={draft}
        onChange={({ target }) => setDraft(target.value)}
      />
      {error !== null && (
        <p role="alert" className="line-clamp-2 px-4 text-xs text-bad" title={error}>
          {error}
        </p>
      )}
      <div className="flex items-center gap-1 px-3 pt-1 pb-2.5 text-xs">
        <select
          aria-label="Project"
          className="max-w-60 truncate rounded py-0.5 text-muted hover:text-text"
          value={projectId}
          onChange={({ target }) => setChosen(ProjectId.make(target.value))}
        >
          <option value={SCRATCH}>Scratch</option>
          {projects.map(({ id, name }) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
        <div className="drag flex-1 self-stretch" />
        <button
          type="button"
          disabled={!canAsk}
          className={`${BUTTON} text-muted hover:text-text`}
          onClick={() => ask('open')}
        >
          Open ⌘↵
        </button>
        <button type="button" disabled={!canAsk} className={`${BUTTON} bg-accent text-bg`} onClick={() => ask('close')}>
          Ask ↵
        </button>
      </div>
    </main>
  )
}
