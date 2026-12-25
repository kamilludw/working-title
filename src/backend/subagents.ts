import { changeLine, type ItemContent } from '../shared/domain.ts'

export type Subagent = Extract<ItemContent, { _tag: 'Subagent' }>

/** The whole item is stored and sent again with every step. */
const MOST_STEPS = 200
const LONGEST_STEP = 300

/** One line for something a subagent did, or null for what isn't worth one. */
const stepOf = (content: ItemContent) => {
  switch (content._tag) {
    case 'Command':
      return content.command
    case 'Tool':
      return content.name
    case 'FileChange':
      // It has only begun.
      return changeLine('running', content.changes)
    case 'Subagent':
      return `Started “${content.name}”`
    default:
      return null
  }
}

/** The subagent after it did that, or null when there is nothing to tell. */
export const withStep = (subagent: Subagent, did: ItemContent): Subagent | null => {
  const step = stepOf(did)?.trim().split('\n', 1)[0]?.slice(0, LONGEST_STEP)
  return step ? { ...subagent, steps: [...subagent.steps, step].slice(-MOST_STEPS) } : null
}
