import type { ItemContent } from './domain.ts'

export type Subagent = Extract<ItemContent, { _tag: 'Subagent' }>

/** Once it is over, there is nothing to stop. */
export const ended = ({ task: _, ...subagent }: Subagent): Subagent => subagent
