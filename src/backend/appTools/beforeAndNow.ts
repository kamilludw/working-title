import { Effect } from 'effect'
import { isRefusal, type ThreadId } from '../../shared/domain.ts'
import { rowsText } from '../../shared/examples.ts'
import { heldIn } from '../claude/held.ts'
import { type Example, Examples } from '../examples/Examples.ts'
import { Lookouts } from '../Lookouts.ts'
import { Threads } from '../Threads.ts'
import type { Tool } from './mcpServer.ts'

const MOST = 12

export const BEFORE_AND_NOW: Tool = {
  name: 'before_and_now',
  description:
    'Shows the user what your change does: has the app run a few examples on the files from before their message and on those now, and puts both results in a small table below your reply. It runs them on the new files again when your turn ends. You see the results, and may call it again: the last call counts. An example that fails on the old files, or prints something else there each time, is left out.',
  inputSchema: {
    type: 'object',
    properties: {
      examples: {
        type: 'array',
        minItems: 1,
        maxItems: MOST,
        description: 'Those that tell most first: what changed, then what had to stay the same',
        items: {
          type: 'object',
          properties: {
            label: { type: 'string', description: 'The case, in the user’s words: 3 pens at €0.35, 19% tax' },
            command: {
              type: 'string',
              description:
                'For /bin/bash -e -o pipefail, in this chat’s folder. Prints the result as one line that the user understands: €1.25, not null, true or a list. Also has to work on the old files, so call what is in both; it may catch an error and print it. No network, writes only to $TMPDIR, 20 seconds. Paths relative to the folder.',
            },
          },
          required: ['label', 'command'],
        },
      },
    },
    required: ['examples'],
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
}

/** Null when it isn't what was asked for. */
const examplesIn = (input: Readonly<Record<string, unknown>>): ReadonlyArray<Example> | null => {
  if (!Array.isArray(input.examples) || input.examples.length === 0 || input.examples.length > MOST) return null
  const examples = input.examples.flatMap((one): ReadonlyArray<Example> => {
    const { command, label } = Object(one)
    if (typeof command !== 'string' || typeof label !== 'string') return []
    const said = { label: label.replace(/\s+/g, ' ').trim().slice(0, 120), command: command.trim() }
    return said.label === '' || said.command === '' ? [] : [said]
  })
  return examples.length === input.examples.length ? examples : null
}

/** Lets an agent show what its change does, by examples that the app runs on the old and the new files. */
export const makeBeforeAndNow = Effect.gen(function* () {
  const shown = yield* Examples
  const lookouts = yield* Lookouts
  const threads = yield* Threads
  return Effect.fnUntraced(function* (threadId: ThreadId, input: Readonly<Record<string, unknown>>) {
    const examples = examplesIn(input)
    if (examples === null) return `Error: give 1 to ${MOST} examples, each with a label and a command.`
    const { projectId } = yield* threads.findThread(threadId)
    const folder = yield* threads.folderOf({ projectId, threadId })
    for (const { command } of examples) {
      const refused = yield* lookouts.refused({ threadId, script: command, stays: null })
      if (refused !== null) return `Error: ${refused}`
      const held = yield* Effect.promise(() => heldIn(command, folder, folder))
      if (held !== null)
        return `Error: \`${held}\` may reach others or delete something. An example only prints a result.`
    }
    const answer = yield* shown.compare(threadId, examples)
    if (answer === null)
      return 'Error: the user was not asked, as they aren’t there or this chat’s turn had ended, so nothing ran.'
    if (isRefusal(answer)) return `The user declined this and said: ${answer.because}`
    if (typeof answer === 'string') return 'The user said no. Don’t ask again unless they want it.'
    const { leftOut, rows } = answer
    const left = leftOut.map(({ label, why }) => `\n- ${label}: ${why}`).join('')
    if (rows.length === 0) return `Error: there is nothing to show.${left}`
    return `${rowsText(rows)}${left && `\n\nLeft out:${left}`}\n\nThe user gets this as a table below your reply, so don’t repeat it there.`
  })
})
