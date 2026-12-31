import { Clock, Effect, Fiber, Layer, Option, Stream } from 'effect'
import { isRefusal, type Provider, type ThreadId } from '../../shared/domain.ts'
import { goesAlone } from '../../shared/followUp.ts'
import { signInEndText } from '../../shared/obstacleText.ts'
import { Accounts } from '../Accounts.ts'
import { FollowUps, isLowered } from '../FollowUps.ts'
import { Threads } from '../Threads.ts'
import { AppTools } from './access.ts'
import { BEFORE_AND_NOW, makeBeforeAndNow } from './beforeAndNow.ts'
import { EARLIER_CHATS, makeEarlierChats } from './earlierChats.ts'
import { KEEP_CHECKING, makeKeepChecking } from './keepChecking.ts'
import type { Tool, ToolResult } from './mcpServer.ts'
import { makePlanLeft, PLAN_LEFT } from './planLeft.ts'
import { makeReview, REVIEW } from './review.ts'
import { makeSetAside, SET_ASIDE } from './setAside.ts'
import { afterCall, STEPS, type Steps } from './steps.ts'
import { distance, localTime, moment, timeOf } from './time.ts'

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

const textOf = (value: unknown) => (typeof value === 'string' ? value.trim() : '')

const said = (text: string, isError = false): ToolResult => ({ content: [{ type: 'text', text }], isError })

/**
 * Lets an agent set the follow-up of its own chat, have the app keep an eye on something, see what is left of the plan,
 * look in earlier chats, set things aside, show what its change does and have the other agent review it, and Claude tell its steps. The app
 * asks the user itself where it has to, so that Full access doesn't skip it.
 */
export const agentTools = Layer.effectDiscard(
  Effect.gen(function* () {
    const { serve } = yield* AppTools
    const followUps = yield* FollowUps
    const threads = yield* Threads
    const accounts = yield* Accounts
    const planLeft = yield* makePlanLeft
    const earlierChats = yield* makeEarlierChats
    const keepChecking = yield* makeKeepChecking
    const beforeAndNow = yield* makeBeforeAndNow
    const review = yield* makeReview
    const setAside = yield* makeSetAside
    const run = Effect.runForkWith(yield* Effect.context())

    const setFollowUp = Effect.fnUntraced(function* (threadId: ThreadId, input: Readonly<Record<string, unknown>>) {
      const text = textOf(input.message)
      if (text === '') return 'Error: message is empty.'
      const now = yield* Clock.currentTimeMillis
      const time = timeOf(input, now)
      if (typeof time === 'string') return time
      const all = Option.getOrThrow(yield* Stream.runHead(followUps.all))
      const other = all.find((followUp) => followUp.threadId === threadId) ?? null
      const thread = yield* threads.findThread(threadId)
      const isLess = isLowered(thread)
      const isAlone = goesAlone(thread)
      const status = yield* thread.provider === 'claude'
        ? accounts.status(thread.account).pipe(
            Effect.timeout('5 seconds'),
            Effect.orElseSucceed(() => null),
          )
        : Effect.succeed(null)
      const signIn = signInEndText(status, time)
      const reasons = [
        ...(isLess ? ['Runs with Edit files, not Full access.'] : []),
        ...(isAlone ? ['Claude decides about commands then. A push or merge waits for you.'] : []),
        ...(signIn === null ? [] : [signIn]),
        ...(other ? [`Replaces the one of ${moment(other.at)}: ${other.text}`] : []),
      ]
      const answer = yield* threads.askUser(threadId, {
        title: `Follow up ${moment(time)} (in ${distance(time - now)})?`,
        detail: text,
        reason: reasons.join('\n') || null,
      })
      if (answer === null)
        return 'Error: the user was not asked, as they aren’t there or this chat’s turn had ended. Say in your report that a follow-up is still wanted.'
      if (isRefusal(answer)) return `The user declined this and said: ${answer.because}`
      if (answer !== 'accept') return 'The user said no. Don’t ask again unless they want it.'
      yield* followUps.save({ threadId, at: time, text }, { replaces: other })
      const limits = isLess
        ? ' It runs with Edit files, not Full access, so commands may wait for the user.'
        : isAlone
          ? ' Nobody has to be there then: what would ask is refused, and a push or merge waits for the user.'
          : ''
      return `You get that message on ${localTime(time)}. Until then there is nothing to wait for.${limits}`
    })

    // Codex keeps a list of its own, which the app shows.
    const offered = (provider: Provider, looksBack: boolean) => [
      FOLLOW_UP,
      KEEP_CHECKING,
      BEFORE_AND_NOW,
      // Nor to set aside: what a reviewer notices is its reply.
      ...(looksBack ? [EARLIER_CHATS, SET_ASIDE] : []),
      // Not for a reviewer, or two agents could go on for ever, and that one looks back neither.
      ...(looksBack && provider !== 'local' ? [REVIEW] : []),
      // A model on this computer has no plan.
      ...(provider === 'local' ? [] : [PLAN_LEFT]),
      ...(provider === 'claude' ? [STEPS] : []),
    ]
    const answerTo = (threadId: ThreadId, name: string, input: unknown) => {
      switch (name) {
        case FOLLOW_UP.name:
          return setFollowUp(threadId, Object(input))
        case KEEP_CHECKING.name:
          return keepChecking(threadId, Object(input))
        case BEFORE_AND_NOW.name:
          return beforeAndNow(threadId, Object(input))
        case SET_ASIDE.name:
          return setAside(threadId, Object(input))
        case REVIEW.name:
          return review(threadId)
        case PLAN_LEFT.name:
          return planLeft(threadId)
        case EARLIER_CHATS.name:
          return earlierChats(threadId, Object(input))
        default:
          return Effect.succeed(`Error: there is no ${name}.`)
      }
    }
    serve(offered, (threadId) => {
      let steps: Steps | null = null
      return async (name, input, stopped) => {
        if (name === STEPS.name) {
          const after = afterCall(steps, input)
          steps = after.steps
          return said(after.answer)
        }
        const working = run(
          answerTo(threadId, name, input).pipe(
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
