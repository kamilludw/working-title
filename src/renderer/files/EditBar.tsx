import type { EditorView } from '@codemirror/view'
import { useAtom, useAtomSet } from '@effect/atom-react'
import { Effect } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import { type RefObject, useEffect, useMemo, useRef } from 'react'
import type { Place } from '../../shared/domain.ts'
import { Rejected } from '../../shared/rejected.ts'
import { Backend } from '../backend.ts'
import { errorAtom, messageOf } from '../call.ts'
import { Icon, IconButton } from '../Icon.tsx'
import { change, end, type Here, materialIn, undo } from './editHere.ts'
import { inHalf, wishAtom } from './state.ts'
import { nameOf, type Side } from './tabs.ts'

const BUTTON = 'shrink-0 rounded border border-line px-2 py-0.5 text-text hover:bg-bg'

/** Below the editor: tells an agent what to do with the marked lines, and keeps or undoes that. */
export const EditBar = (props: {
  readonly own: RefObject<EditorView | null>
  readonly place: Place
  readonly path: string
  readonly file: string
  readonly side: Side
  readonly here: Here
  readonly input: RefObject<HTMLInputElement | null>
}) => {
  const { file, here, input, own, path, place, side } = props
  const [wish, setWish] = useAtom(wishAtom(inHalf(side, file)))
  const setError = useAtomSet(errorAtom)
  const [result, ask] = useAtom(
    useMemo(
      () =>
        Backend.runtime.fn((wish: string) => {
          const view = own.current
          const material = view && materialIn(view.state)
          if (!material) return Effect.void
          return Backend.use((client) => client('EditCode', { place, path, wish, ...material })).pipe(
            Effect.flatMap((lines) => {
              const changed = change(view.state, material.lines, lines)
              if (changed === null) return new Rejected({ message: 'These lines have changed meanwhile.' })
              view.dispatch(changed)
              setWish('')
              return Effect.void
            }),
          )
        }),
      [own, path, place, setWish],
    ),
  )
  useEffect(() => {
    input.current?.focus()
    input.current?.select()
  }, [input])
  const isChanged = here.before !== null
  const writing = result.waiting
  const wasWriting = useRef(false)
  // When the bar goes, or another chat has the same file open. The lines and what they were are only known to this one.
  useEffect(
    () => () => {
      if (!wasWriting.current) return
      wasWriting.current = false
      ask(Atom.Interrupt)
      setError(`Your last request for ${nameOf(path)} was stopped: you left while the agent was writing.`)
    },
    [ask, path, setError],
  )
  // Not while drawing, and after the effect above, which is about what was drawn before.
  useEffect(() => {
    wasWriting.current = writing
  }, [writing])

  const leave = () => {
    setWish('')
    own.current?.dispatch(end)
    own.current?.focus()
  }
  const back = () => {
    const undone = own.current && undo(own.current.state)
    if (undone) own.current?.dispatch(undone)
    leave()
  }
  const stop = () => ask(Atom.Interrupt)
  return (
    <form
      aria-label="Change with the agent"
      className="border-t border-line bg-panel px-3 py-1.5 text-xs"
      onSubmit={(event) => {
        event.preventDefault()
        if (writing) return
        if (wish.trim() !== '') ask(wish)
        else if (isChanged) leave()
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
        event.stopPropagation()
        if (writing) stop()
        else if (isChanged) back()
        else leave()
      }}
    >
      <div className="flex items-center gap-2">
        <Icon name="draft" className={`shrink-0 ${writing ? 'text-accent motion-safe:animate-pulse' : 'text-muted'}`} />
        <input
          ref={input}
          aria-label="What to change"
          placeholder={isChanged ? 'Something else?' : 'What to do with these lines'}
          value={wish}
          readOnly={writing}
          className="min-w-0 flex-1 bg-transparent py-1 text-text outline-none! placeholder:text-muted"
          onChange={(event) => setWish(event.target.value)}
        />
        {writing ? (
          <IconButton icon="stop" label="Stop writing" title="Stop (Esc)" onClick={stop} />
        ) : isChanged ? (
          <>
            <button type="button" className={BUTTON} title="Esc" onClick={back}>
              Undo
            </button>
            <button type="button" className={BUTTON} title="↵" onClick={leave}>
              Keep
            </button>
          </>
        ) : (
          <IconButton icon="close" label="Close" title="Close (Esc)" onClick={leave} />
        )}
      </div>
      {!writing && AsyncResult.isFailure(result) && !AsyncResult.isInterrupted(result) && (
        <p role="alert" className="pb-1 pl-6 text-bad wrap-anywhere">
          {messageOf(result.cause)}
        </p>
      )}
    </form>
  )
}
