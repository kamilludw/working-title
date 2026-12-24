import { Clock, Effect, Fiber, Layer, Option, Stream } from 'effect'
import { isRefusal, type ThreadId } from '../../shared/domain.ts'
import { FollowUps } from '../FollowUps.ts'
import { Threads } from '../Threads.ts'
import { AppTools } from './access.ts'
import type { Tool, ToolResult } from './mcpServer.ts'

export const FOLLOW_UP: Tool = {
  name: 'follow_up',
  description:
    'Sends you a message in this chat at a set time, so that you can check something then. The user has to agree, and can change it. A chat has one at most: another replaces it. Only sent if the app runs then or within 12 hours.',
  inputSchema: {
    type: 'object',
    properties: {
      at: { type: 'string', description: 'When, in local time: 2026-12-31T09:30' },
      message: { type: 'string', description: 'What to do then. You will still know this chat.' },
    },
    required: ['at', 'message'],
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
}

const moment = new Intl.DateTimeFormat('en-GB', {
  ...{ weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' },
  ...{ hour: '2-digit', minute: '2-digit' },
})
const localTime = (at: number) => {
  const date = new Date(at)
  return new Date(at - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}

const textOf = (value: unknown) => (typeof value === 'string' ? value.trim() : '')

/** Lets an agent set the follow-up of its own chat. The app asks the user itself, so that Full access doesn't skip it. */
export const followUpTool = Layer.effectDiscard(
  Effect.gen(function* () {
    const { serve } = yield* AppTools
    const followUps = yield* FollowUps
    const threads = yield* Threads
    const run = Effect.runForkWith(yield* Effect.context())

    const setFollowUp = Effect.fnUntraced(function* (threadId: ThreadId, input: Readonly<Record<string, unknown>>) {
      const [at, text] = [textOf(input.at), textOf(input.message)]
      // Without a time, a date would be that of London.
      const time = /^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(at) ? new Date(at).getTime() : Number.NaN
      if (Number.isNaN(time)) return 'Error: at has to be like 2026-12-31T09:30.'
      if (text === '') return 'Error: message is empty.'
      const now = yield* Clock.currentTimeMillis
      if (time <= now) return `Error: that has passed. It is ${localTime(now)} now.`
      const all = Option.getOrThrow(yield* Stream.runHead(followUps.all))
      const other = all.find((followUp) => followUp.threadId === threadId) ?? null
      const isLowered = (yield* threads.findThread(threadId)).permission === 'full'
      const reasons = [
        ...(isLowered ? ['Runs with Edit files, not Full access.'] : []),
        ...(other ? [`Replaces the one of ${moment.format(other.at)}: ${other.text}`] : []),
      ]
      const answer = yield* threads.askUser(threadId, {
        title: `Follow up ${moment.format(time)}?`,
        detail: text,
        reason: reasons.join('\n') || null,
      })
      if (answer === null)
        return 'Error: the user was not asked, as this chat’s turn had ended. Say in your report that a follow-up is still wanted.'
      if (isRefusal(answer)) return `The user declined this and said: ${answer.because}`
      if (answer !== 'accept') return 'The user said no. Don’t ask again unless they want it.'
      yield* followUps.save({ threadId, at: time, text }, { replaces: other })
      const limits = isLowered ? ' It runs with Edit files, not Full access, so commands may wait for the user.' : ''
      return `You get that message on ${localTime(time)}. Until then there is nothing to wait for.${limits}`
    })

    serve([FOLLOW_UP], (threadId) => (name, input, stopped) => {
      if (name !== FOLLOW_UP.name)
        return Promise.resolve({ content: [{ type: 'text', text: `There is no ${name}.` }], isError: true })
      const working = run(
        setFollowUp(threadId, Object(input)).pipe(
          Effect.catch(({ message }) => Effect.succeed(`Error: ${message}`)),
          Effect.map((text): ToolResult => ({ content: [{ type: 'text', text }], isError: text.startsWith('Error:') })),
        ),
      )
      stopped.addEventListener('abort', () => run(Fiber.interrupt(working)))
      return new Promise((resolve) =>
        working.addObserver((exit) =>
          resolve(
            exit._tag === 'Success'
              ? exit.value
              : { content: [{ type: 'text', text: 'It was stopped.' }], isError: true },
          ),
        ),
      )
    })
  }),
)
