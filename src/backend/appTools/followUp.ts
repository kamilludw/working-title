import { Clock, Effect, Fiber, Layer, Option, Stream } from 'effect'
import { isRefusal, type Provider, type ThreadId } from '../../shared/domain.ts'
import { FollowUps } from '../FollowUps.ts'
import { Threads } from '../Threads.ts'
import { AppTools } from './access.ts'
import type { Tool, ToolResult } from './mcpServer.ts'
import { afterCall, STEPS, type Steps } from './steps.ts'

export const FOLLOW_UP: Tool = {
  name: 'follow_up',
  description:
    'Sends you a message in this chat at a set time or after some minutes, so that you can check something then. The user has to agree, and can change it. A chat has one at most: another replaces it. Only sent if the app runs then or within 12 hours.',
  inputSchema: {
    type: 'object',
    properties: {
      minutes: { type: 'number', description: 'How long from now. For “in 3 hours” use this: 180' },
      at: { type: 'string', description: 'Or when, in local time: 2026-12-31T09:30' },
      message: { type: 'string', description: 'What to do then. You will still know this chat.' },
    },
    required: ['message'],
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
}

const moment = (at: number) =>
  new Date(at).toLocaleString('en-GB', {
    ...{ weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' },
    ...{ hour: '2-digit', minute: '2-digit' },
  })
const localTime = (at: number) => {
  const date = new Date(at)
  return new Date(at - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}

/** Ten years, in minutes. */
const LONGEST = 10 * 365 * 24 * 60

const textOf = (value: unknown) => (typeof value === 'string' ? value.trim() : '')

/** What an agent asked for, or what is wrong with it. It often doesn't know what time it is, so the app does the sum. */
export const timeOf = (input: Readonly<Record<string, unknown>>, now: number): number | string => {
  const at = textOf(input.at)
  const { minutes } = input
  if (at !== '' && typeof minutes === 'number') return 'Error: give at or minutes, not both.'
  if (typeof minutes === 'number' && minutes >= 1 && minutes <= LONGEST) return now + minutes * 60_000
  // Without a time, a date would be that of London.
  const time = /^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(at) ? new Date(at).getTime() : Number.NaN
  if (Number.isNaN(time)) return 'Error: give minutes from now, or at like 2026-12-31T09:30.'
  return time > now ? time : `Error: that has passed. It is ${localTime(now)} now.`
}

/** `3 h 20 min`: a wrong time is easier to see as how long it is until then. */
export const distance = (ms: number) => {
  const minutes = Math.max(1, Math.round(ms / 60_000))
  if (minutes < 60) return `${minutes} min`
  const [hours, rest] = [Math.floor(minutes / 60), minutes % 60]
  if (hours >= 48) return `${Math.round(hours / 24)} days`
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`
}

const said = (text: string, isError = false): ToolResult => ({ content: [{ type: 'text', text }], isError })

/**
 * Lets an agent set the follow-up of its own chat, and Claude tell its steps. The app asks the user of the first itself,
 * so that Full access doesn't skip it.
 */
export const agentTools = Layer.effectDiscard(
  Effect.gen(function* () {
    const { serve } = yield* AppTools
    const followUps = yield* FollowUps
    const threads = yield* Threads
    const run = Effect.runForkWith(yield* Effect.context())

    const setFollowUp = Effect.fnUntraced(function* (threadId: ThreadId, input: Readonly<Record<string, unknown>>) {
      const text = textOf(input.message)
      if (text === '') return 'Error: message is empty.'
      const now = yield* Clock.currentTimeMillis
      const time = timeOf(input, now)
      if (typeof time === 'string') return time
      const all = Option.getOrThrow(yield* Stream.runHead(followUps.all))
      const other = all.find((followUp) => followUp.threadId === threadId) ?? null
      const isLowered = (yield* threads.findThread(threadId)).permission === 'full'
      const reasons = [
        ...(isLowered ? ['Runs with Edit files, not Full access.'] : []),
        ...(other ? [`Replaces the one of ${moment(other.at)}: ${other.text}`] : []),
      ]
      const answer = yield* threads.askUser(threadId, {
        title: `Follow up ${moment(time)} (in ${distance(time - now)})?`,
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

    // Codex keeps a list of its own, which the app shows.
    const offered = (provider: Provider) => (provider === 'claude' ? [FOLLOW_UP, STEPS] : [FOLLOW_UP])
    serve(offered, (threadId) => {
      let steps: Steps | null = null
      return async (name, input, stopped) => {
        if (name === STEPS.name) {
          const after = afterCall(steps, input)
          steps = after.steps
          return said(after.answer)
        }
        if (name !== FOLLOW_UP.name) return said(`There is no ${name}.`, true)
        const working = run(
          setFollowUp(threadId, Object(input)).pipe(
            Effect.catch(({ message }) => Effect.succeed(`Error: ${message}`)),
            Effect.map((text) => said(text, text.startsWith('Error:'))),
          ),
        )
        stopped.addEventListener('abort', () => run(Fiber.interrupt(working)))
        return new Promise((resolve) =>
          working.addObserver((exit) => resolve(exit._tag === 'Success' ? exit.value : said('It was stopped.', true))),
        )
      }
    })
  }),
)
