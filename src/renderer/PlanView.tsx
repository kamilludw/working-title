import { useContext } from 'react'
import type { PlanStep } from '../shared/domain.ts'
import { Icon, type IconName } from './Icon.tsx'
import { StayContext } from './stay.ts'

const LOOKS: Readonly<Record<PlanStep['status'], { readonly icon: IconName; readonly text: string }>> = {
  completed: { icon: 'check', text: 'text-muted' },
  running: { icon: 'chevron', text: 'text-accent' },
  pending: { icon: 'circle', text: '' },
}

/** One line that says where the agent is, and opens to the whole list. */
export const PlanView = ({ steps }: { readonly steps: ReadonlyArray<PlanStep> }) => {
  const stay = useContext(StayContext)
  const done = steps.filter(({ status }) => status === 'completed').length
  const now = steps.find(({ status }) => status === 'running') ?? steps.find(({ status }) => status === 'pending')
  return (
    <details aria-label="Plan" className="rounded-lg border border-line text-xs">
      {/* biome-ignore lint/a11y/noStaticElementInteractions: a summary is a button, also for the keyboard. */}
      <summary
        className="flex cursor-pointer items-center gap-2 px-3 py-1.5"
        // It opens just after this.
        onClick={({ currentTarget }) => stay(!currentTarget.closest('details')?.open)}
      >
        <Icon name={now ? 'chevron' : 'check'} className="text-muted in-open:rotate-90" />
        <span className="shrink-0 text-muted tabular-nums">
          {now ? `${done + 1} of ${steps.length}:` : `${steps.length} of ${steps.length} done`}
        </span>
        {now && <span className="truncate">{now.text}</span>}
      </summary>
      <ul className="max-h-60 space-y-1 overflow-y-auto border-t border-line px-3 py-2">
        {steps.map(({ status, text }, at) => (
          <li key={at} aria-current={status === 'running'} className={`flex gap-2 ${LOOKS[status].text}`}>
            <Icon name={LOOKS[status].icon} className="mt-0.5" />
            {status === 'completed' && <span className="sr-only">Done:</span>}
            {text}
          </li>
        ))}
      </ul>
    </details>
  )
}
