import type { ItemContent, ItemStatus } from './domain.ts'

export type Workflow = Extract<ItemContent, { _tag: 'Workflow' }>
type Phase = Workflow['phases'][number]

export const agentsIn = ({ done, failed, running, stopped, waiting }: Phase) =>
  done.length + failed.length + running.length + stopped.length + waiting.length
const sumOf = (phases: ReadonlyArray<Phase>, count: (phase: Phase) => number) =>
  phases.reduce((sum, phase) => sum + count(phase), 0)

/** Like `10 of 26 done · 1 failed · Verify`: of the whole run, and the furthest phase that has begun. */
export const progressOf = ({ phases }: Workflow, status: ItemStatus) => {
  const failed = sumOf(phases, (phase) => phase.failed.length)
  const at = phases.findLast((phase) => agentsIn(phase) > phase.waiting.length)
  return [
    `${sumOf(phases, ({ done }) => done.length)} of ${sumOf(phases, agentsIn)} done`,
    failed > 0 && `${failed} failed`,
    status === 'running' && at?.name,
  ]
    .filter(Boolean)
    .join(' · ')
}

/** Once it is over, nobody works in it or waits to begin, and there is nothing to stop. */
export const ended = ({ task: _, ...workflow }: Workflow): Workflow => ({
  ...workflow,
  phases: workflow.phases.map(({ running, stopped, waiting, ...phase }) => ({
    ...phase,
    running: [],
    waiting: [],
    stopped: [...stopped, ...running.map(({ name }) => name), ...waiting],
  })),
})
