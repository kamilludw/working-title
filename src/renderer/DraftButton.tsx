import { useAtom, useAtomSet } from '@effect/atom-react'
import { AsyncResult, Atom } from 'effect/reactivity'
import { messageOf } from './call.ts'
import { useAppCommands } from './commands.ts'
import type { Drafted } from './drafts.ts'
import { IconButton } from './Icon.tsx'
import { terminalTallAtom } from './ui.ts'

/** Runs an agent that writes something, as one of the atoms in `drafts.ts` does. */
export const useDraft = <A, I>(atom: Atom.AtomResultFn<I, Drafted<A>, { readonly message: string }>) => {
  const [result, run] = useAtom(atom)
  return {
    writing: result.waiting,
    /** What it wrote last. */
    drafted: AsyncResult.isSuccess(result) ? result.value : null,
    failure:
      !result.waiting && AsyncResult.isFailure(result) && !AsyncResult.isInterrupted(result)
        ? messageOf(result.cause)
        : null,
    write: (input: I) => run(input),
    stop: () => run(Atom.Interrupt),
    dismiss: () => run(Atom.Reset),
  }
}

/** Why nothing was written, until the user has seen it. */
export const DraftFailure = (props: { readonly failure: string | null; readonly onDismiss: () => void }) =>
  props.failure !== null && (
    <div role="alert" className="mt-1 flex items-start gap-2 text-xs text-bad">
      <p className="min-w-0 flex-1 py-1 wrap-anywhere">{props.failure}</p>
      <IconButton icon="close" label="Dismiss" onClick={props.onDismiss} />
    </div>
  )

/** Starts the agent and stops it, here and in the palette. `onBack` is there while its text can be taken back. */
export const DraftButton = (props: {
  /** What it is called in the palette. */
  readonly command: string
  readonly writing: boolean
  readonly disabled: boolean
  readonly onWrite: () => void
  readonly onStop: () => void
  readonly onBack: (() => void) | null
}) => {
  const { disabled, onBack, onStop, onWrite, command, writing } = props
  const setTall = useAtomSet(terminalTallAtom)
  const write = () => {
    // It would hide the text.
    setTall(false)
    onWrite()
  }
  useAppCommands(writing || disabled ? [] : [{ id: 'draft', title: command, run: write }])
  return (
    <span className="flex">
      {onBack && !writing && (
        <IconButton icon="undo" label="Back to my text" title="Back to my text" onClick={onBack} />
      )}
      {writing ? (
        <span className="flex text-accent motion-safe:animate-pulse">
          <IconButton icon="stop" label="Stop writing" title="Stop writing" onClick={onStop} />
        </span>
      ) : (
        <IconButton
          icon="draft"
          label="Let the agent write it"
          title="Let the agent write it"
          disabled={disabled}
          onClick={write}
        />
      )}
    </span>
  )
}
