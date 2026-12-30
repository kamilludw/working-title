import { useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import type { Place } from '../shared/domain.ts'
import { useCall } from './call.ts'
import { Icon } from './Icon.tsx'
import { terminalsAtom, useShowTerminal } from './terminal/state.ts'

/** What the user typed after `!` and still runs in a chat. */
export const RunningLines = ({ place }: { readonly place: Place }) => {
  const terminals = AsyncResult.getOrElse(useAtomValue(terminalsAtom), () => [])
  const call = useCall()
  const show = useShowTerminal()
  const lines = terminals.filter((one) => one.command?.kind === 'line' && one.place.threadId === place.threadId)
  if (lines.length === 0) return null
  return (
    <ul data-keep aria-label="Your commands" className="mb-2 rounded-lg border border-line text-xs">
      {lines.map((terminal) => (
        <li
          key={terminal.id}
          className="flex items-center gap-2 py-0.5 pr-1 pl-3 not-first:border-t not-first:border-line"
        >
          <Icon name="terminal" className="shrink-0 text-muted" />
          <button
            type="button"
            title="Show its terminal"
            className="min-w-0 flex-1 truncate text-left font-mono hover:underline"
            onClick={() => show(terminal)}
          >
            {terminal.name}
          </button>
          <button
            type="button"
            className="rounded px-2 py-1 text-muted hover:bg-panel hover:text-text"
            title="Stop it, and tell the agent nothing"
            onClick={() => void call((client) => client('CloseTerminal', { terminalId: terminal.id, ask: false }))}
          >
            Stop<span className="sr-only"> {terminal.name}</span>
          </button>
        </li>
      ))}
    </ul>
  )
}
