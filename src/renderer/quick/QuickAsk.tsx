import { RegistryContext, useAtom, useAtomValue } from '@effect/atom-react'
import { Effect, Exit } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { type ClipboardEvent, type KeyboardEvent, useContext, useEffect, useRef, useState } from 'react'
import { ProjectId, SCRATCH, type ThreadId } from '../../shared/domain.ts'
import { keepGoingIn, keepGoingLabel, keepGoingTitle } from '../../shared/keepGoing.ts'
import { workspaceAtom } from '../backend.ts'
import { reporting, useCall, useError } from '../call.ts'
import { IconButton } from '../Icon.tsx'
import { HARD_TO_READ, isPicture, isText, readImage } from '../imageFile.ts'
import { Switch } from '../Switch.tsx'
import { saved } from '../ui.ts'

const draftAtom = saved('quick-draft', '')
/** The one asked last. */
const projectAtom = saved<ProjectId>('quick-project', SCRATCH)

/** A pasted picture, or a part of one. There is no chat yet that could keep it. */
interface Pasted {
  readonly key: string
  readonly base64: string
  readonly isHardToRead: boolean
}
const NONE: ReadonlyArray<Pasted> = []

const BUTTON = 'shrink-0 rounded px-2 py-0.5 disabled:opacity-50'

export const QuickAsk = () => {
  const workspace = useAtomValue(workspaceAtom)
  const [draft, setDraft] = useAtom(draftAtom)
  const [chosen, setChosen] = useAtom(projectAtom)
  const call = useCall()
  const error = useError()
  const registry = useContext(RegistryContext)
  const [pictures, setPictures] = useState(NONE)
  /** Pictures that are still being read. */
  const [reading, setReading] = useState(0)
  const [asking, setAsking] = useState(false)
  /** Whether the user switched off what the words ask for. */
  const [declined, setDeclined] = useState(false)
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
  const going = keepGoingIn(draft, Date.now())
  const canAsk = isReady && !asking && reading === 0 && (draft.trim() !== '' || pictures.length > 0)

  const write = (text: string) => {
    setDraft(text)
    // What is written next is about something else.
    if (keepGoingIn(text, Date.now()) === null) setDeclined(false)
  }
  const ask = async (then: 'close' | 'open') => {
    if (!canAsk) return
    setAsking(true)
    const kept = declined ? null : going
    let made: ThreadId | null = null
    await call((client) =>
      Effect.gen(function* () {
        const { id: threadId } = yield* projectId === SCRATCH
          ? client('CreateScratchChat', undefined)
          : client('CreateThread', { projectId })
        yield* Effect.forEach(pictures, ({ base64 }) => client('AddImage', { threadId, base64 })).pipe(
          Effect.flatMap((images) =>
            client('SendTurn', {
              threadId,
              message: { text: draft, images, ...(kept && { leaves: true }) },
              when: 'afterTurn',
            }),
          ),
          // All of it is still here to be sent again.
          Effect.tapError(() => Effect.ignore(client('DeleteThread', { threadId }))),
        )
        made = threadId
        if (kept) yield* client('KeepGoing', { threadId, going: kept })
      }),
    )
    setAsking(false)
    if (made === null) return
    write('')
    setPictures(NONE)
    await (then === 'open' ? window.bridge.quickAsk.open(made) : window.bridge.quickAsk.close())
  }
  const onPaste = async (event: ClipboardEvent) => {
    const files = [...event.clipboardData.files]
    if (asking || !files.some(isPicture) || isText(event.clipboardData)) return
    event.preventDefault()
    setReading((n) => n + files.length)
    const report = reporting(registry)
    const read = await Promise.allSettled(files.map(readImage))
    const added = read.flatMap((image) =>
      image.status === 'fulfilled'
        ? image.value.parts.map((base64) => ({ ...image.value, base64, key: crypto.randomUUID() }))
        : [],
    )
    setPictures((before) => [...before, ...added])
    setReading((n) => n - files.length)
    const unread = read.find((image) => image.status === 'rejected')
    // Once a message has gone, what was wrong with a picture no longer matters.
    if (unread) report(new Set(['AddImage', 'SendTurn']), Exit.fail(unread.reason))
    else report(new Set(['AddImage']), Exit.void)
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
        onChange={({ target }) => write(target.value)}
        onPaste={onPaste}
      />
      {error !== null && (
        <p role="alert" className="line-clamp-2 px-4 text-xs text-bad" title={error}>
          {error}
        </p>
      )}
      {pictures.some(({ isHardToRead }) => isHardToRead) && (
        <p role="status" className="px-4 text-xs text-muted">
          {HARD_TO_READ}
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
        {pictures.length > 0 && (
          <ul aria-label="Images" className="flex min-w-0 gap-1 overflow-x-auto">
            {pictures.map(({ base64, key }) => (
              <li key={key} className="flex shrink-0 items-center">
                <img
                  src={`data:;base64,${base64}`}
                  alt=""
                  className="size-7 rounded border border-line object-contain"
                />
                <IconButton
                  icon="trash"
                  label="Remove image"
                  disabled={asking}
                  onClick={() => {
                    setPictures(pictures.filter((it) => it.key !== key))
                    box.current?.focus()
                  }}
                />
              </li>
            ))}
          </ul>
        )}
        <div className="drag flex-1 self-stretch" />
        {going && (
          <span className="mr-2 shrink-0 text-muted">
            <Switch
              label={keepGoingLabel(declined ? null : going.until)}
              // A new chat never begins with Full access.
              title={keepGoingTitle(going.until, false, true)}
              checked={!declined}
              disabled={asking}
              onChange={(on) => setDeclined(!on)}
            />
          </span>
        )}
        <button
          type="button"
          disabled={!canAsk}
          className={`${BUTTON} text-muted hover:text-text`}
          onClick={() => ask('open')}
        >
          Open ⌘⏎
        </button>
        <button type="button" disabled={!canAsk} className={`${BUTTON} bg-accent text-bg`} onClick={() => ask('close')}>
          Ask ⏎
        </button>
      </div>
    </main>
  )
}
