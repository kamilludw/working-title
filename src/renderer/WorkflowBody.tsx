import { useAtomValue } from '@effect/atom-react'
import type { ReactNode } from 'react'
import { agentsIn, type Workflow } from '../shared/workflow.ts'
import { lengthOf } from './finish.ts'
import { nowAtom } from './now.ts'

const MINUTE = 60_000

const Agent = (props: { readonly name: string; readonly state: ReactNode; readonly children: ReactNode }) => (
  <li className="flex items-baseline gap-3">
    <span className="w-40 shrink-0 truncate" title={props.name}>
      {props.name}
    </span>
    {/* The app's words, which the search in a chat must not find. */}
    <span data-repeated className="w-16 shrink-0">
      {props.state}
    </span>
    {props.children}
  </li>
)

const Names = (props: { readonly what: string; readonly names: ReadonlyArray<string> }) =>
  props.names.length > 0 && (
    <li className="text-muted">
      <span data-repeated>{props.what}: </span>
      {props.names.join(', ')}
    </li>
  )

/** The agents of a workflow: what went wrong and what runs in full, the rest by name. */
export const WorkflowBody = ({ error, phases }: Workflow) => {
  const now = useAtomValue(nowAtom)
  return (
    <div className="space-y-3 text-xs">
      {error && <p className="text-bad">{error}</p>}
      {phases.map((phase, at) => (
        <section key={at} className="space-y-1">
          {phase.name !== null && (
            <p>
              {phase.name}{' '}
              <span data-repeated className="text-muted tabular-nums">
                {phase.done.length} of {agentsIn(phase)}
              </span>
            </p>
          )}
          <ul className={`space-y-1 ${phase.name === null ? '' : 'pl-3'}`}>
            {phase.failed.map(({ name, why }, index) => (
              <Agent key={index} name={name} state={<span className="text-bad">failed</span>}>
                <span className="min-w-0 flex-1 text-muted">{why}</span>
              </Agent>
            ))}
            {phase.running.map(({ name, now: does, since }, index) => (
              <Agent key={index} name={name} state={now - since < MINUTE ? 'now' : lengthOf(now - since)}>
                <code className="min-w-0 flex-1 truncate font-mono text-muted" title={does}>
                  {does}
                </code>
              </Agent>
            ))}
            <Names what="Done" names={phase.done} />
            <Names what="Stopped" names={phase.stopped} />
            {phase.waiting.length > 0 && (
              <li data-repeated className="text-muted">
                {phase.waiting.length} waiting
              </li>
            )}
          </ul>
        </section>
      ))}
    </div>
  )
}
