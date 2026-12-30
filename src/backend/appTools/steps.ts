import { APP_SERVER } from './access.ts'
import type { Tool } from './mcpServer.ts'

export const STEPS: Tool = {
  name: 'steps',
  description: `Shows the user the steps of the work, above their message box. The user follows the work there, and doesn't read every command.
First call: {"steps": ["Find where X is set", "Change it", "Run the tests"]}: the whole work in order, 2 to 9 steps, a few words each. The first one counts as begun.
When a step is finished: {"next": true}, in the same message as the first call of the next step. The last step is ticked off when your turn ends.
When the work turns out otherwise, or the user wants something else: {"steps": [...], "done": 2} with the whole new list and how many of its first steps are done.
Never send a message with only this call.`,
  inputSchema: {
    type: 'object',
    properties: {
      steps: { type: 'array', items: { type: 'string' } },
      done: { type: 'number' },
      next: { type: 'boolean' },
    },
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
}
/** What Claude calls it. */
export const STEPS_CALL = `mcp__${APP_SERVER}__${STEPS.name}`

/** Without the first sentence, or with a bare “ok” as the answer to a call, later steps often went unreported. */
export const STEPS_INTRO = `The user follows your work on the list of steps that ${STEPS_CALL} shows, not by reading your commands. When a request takes more than two commands or edits, call it in the same message as your first other tool call. Not for a question that you can answer at once.`

/** The first `done` are over, and the one after them is what the agent is at. */
export interface Steps {
  readonly texts: ReadonlyArray<string>
  readonly done: number
}

const textsIn = (value: unknown) => {
  const texts = Array.isArray(value) ? value.map((it) => (typeof it === 'string' ? it.trim() : '')) : []
  return texts.length > 0 && !texts.includes('') ? texts : null
}

const answerTo = ({ done, texts }: Steps) => {
  if (done === texts.length) return `Shown: all ${done} done.`
  const at = `Shown: ${done + 1} of ${texts.length}`
  const next = texts[done + 1]
  return next === undefined
    ? `${at}, the last one.`
    : `${at}. With the call that begins “${next}”, send {"next": true}.`
}

/**
 * The list after a call, and what the agent hears. Both the tool and what reads the agent's calls keep the list for as
 * long as the agent's process runs, so both go by this.
 */
export const afterCall = (
  steps: Steps | null,
  input: unknown,
): { readonly steps: Steps | null; readonly answer: string } => {
  const asked: { readonly steps?: unknown; readonly done?: unknown; readonly next?: unknown } = Object(input)
  const texts = textsIn(asked.steps)
  if (texts) {
    const done = typeof asked.done === 'number' ? Math.min(Math.max(Math.floor(asked.done), 0), texts.length) : 0
    return { steps: { texts, done }, answer: answerTo({ texts, done }) }
  }
  if (asked.next !== true)
    return { steps, answer: 'Nothing changed. Send {"next": true}, or the whole list: {"steps": [...], "done": 2}.' }
  if (steps === null || steps.done === steps.texts.length)
    return { steps, answer: 'There is no list. Send the whole one: {"steps": [...], "done": 2}.' }
  const next = { ...steps, done: steps.done + 1 }
  return { steps: next, answer: answerTo(next) }
}
