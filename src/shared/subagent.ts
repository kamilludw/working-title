import type { ItemContent } from './domain.ts'

export type Subagent = Extract<ItemContent, { _tag: 'Subagent' }>

/** Once it is over, there is nothing to stop, and no time runs. */
export const ended = ({ since: _, task: __, ...subagent }: Subagent): Subagent => subagent
