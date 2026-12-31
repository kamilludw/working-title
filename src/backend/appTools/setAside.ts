import { Effect } from 'effect'
import { oneLine } from '../../shared/asks.ts'
import type { ThreadId } from '../../shared/domain.ts'
import { legible } from '../../shared/legible.ts'
import { SetAsides } from '../SetAsides.ts'
import { Threads } from '../Threads.ts'
import type { Tool } from './mcpServer.ts'

export const SET_ASIDE: Tool = {
  name: 'set_aside',
  description:
    'Keeps something for the user that you will not deal with here: a real problem outside your task, or something you left unfinished, such as a test you switched off. Don’t fix the first kind, set it aside and go on. Only what you have seen in the code. The text must make sense without this chat: file, line, what is wrong, how you saw it. At most five in a chat.',
  inputSchema: {
    type: 'object',
    properties: {
      title: { type: 'string', description: 'A few words. The same title again replaces it' },
      text: { type: 'string', description: 'The task for whoever does it. Leave it out to remove that title' },
    },
    required: ['title'],
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
}

/** It only stores, so nobody is asked. */
export const makeSetAside = Effect.gen(function* () {
  const setAsides = yield* SetAsides
  const threads = yield* Threads
  return Effect.fnUntraced(function* (threadId: ThreadId, input: Readonly<Record<string, unknown>>) {
    const [title, text] = [input.title, input.text].map((it) => (typeof it === 'string' ? it.trim() : ''))
    // The user sends it as their own words, so nothing in it may be hidden.
    const aside = { threadId, title: legible(oneLine(title ?? '')), text: legible(text ?? '') }
    if (aside.title === '') return 'Error: title is empty.'
    const { projectId } = yield* threads.findThread(threadId)
    if (aside.text === '')
      return (yield* setAsides.remove({ threadId, title: aside.title }))
        ? `“${aside.title}” is no longer set aside.`
        : `Error: nothing is set aside as “${aside.title}”.`
    yield* setAsides.save({ ...aside, projectId })
    return 'Set aside. The user sees it when this chat is put away.'
  })
})
