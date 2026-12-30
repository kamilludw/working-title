import { Clock, Effect, Option, Stream } from 'effect'
import { isRefusal, type ThreadId } from '../../shared/domain.ts'
import { type Lookout, leftText, type Pace, paceText } from '../../shared/lookout.ts'
import { nextLook } from '../afterLook.ts'
import { Lookouts } from '../Lookouts.ts'
import { Threads } from '../Threads.ts'
import type { Tool } from './mcpServer.ts'
import { distance, localTime, moment, timeOf } from './time.ts'

export const KEEP_CHECKING: Tool = {
  name: 'keep_checking',
  description:
    'Has the app run a script now and again later, by itself, also when this session has ended. It tells the user, not you, which names came or went, or why it couldn’t look. The user has to agree to exactly this script. A chat has one at most: another replaces it.',
  inputSchema: {
    type: 'object',
    properties: {
      title: { type: 'string', description: 'What is left, in a few words: Servers still on 2.4.1' },
      script: {
        type: 'string',
        description:
          'For /bin/bash -e -o pipefail, in this chat’s folder. Only looks, changes nothing. Prints a line for each thing that is left: a name that stays the same, a tab, details. Nothing when none is left, but fails when it can’t tell: use x=$(…), as a failure inside “for x in $(…)” goes unnoticed. A grep that finds nothing fails too.',
      },
      every: { type: 'number', description: 'Minutes between looks, 5 to 1440. Without it, it looks only once more' },
      minutes: { type: 'number', description: 'How long from now until the next look' },
      at: { type: 'string', description: 'Or when, in local time: 2026-12-31T09:30' },
    },
    required: ['title', 'script'],
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
}

const textOf = (value: unknown) => (typeof value === 'string' ? value.trim() : '')
const DAY = 24 * 60

/** When to look, from what an agent asked for, or what is wrong with that. */
export const paceOf = (
  input: Readonly<Record<string, unknown>>,
  now: number,
): { readonly pace: Pace; readonly next: number } | string => {
  const { every } = input
  if (every !== undefined && !(typeof every === 'number' && Number.isInteger(every) && every >= 5 && every <= DAY))
    return 'Error: every is minutes, from 5 to 1440.'
  const first = every !== undefined && input.at === undefined && input.minutes === undefined ? null : timeOf(input, now)
  if (typeof first === 'string') return first
  if (every === undefined) return first === null ? 'Error: say when.' : { pace: { _tag: 'Once' }, next: first }
  const pace: Pace =
    every === DAY
      ? { _tag: 'Daily', time: localTime(first ?? now).slice(11) }
      : { _tag: 'Every', minutes: every, from: first ?? now + every * 60_000 }
  return { pace, next: first ?? nextLook(pace, now) ?? now }
}

/** Lets an agent hand the app a script that looks at something again and again. The app asks the user of it itself. */
export const makeKeepChecking = Effect.gen(function* () {
  const lookouts = yield* Lookouts
  const threads = yield* Threads
  return Effect.fnUntraced(function* (threadId: ThreadId, input: Readonly<Record<string, unknown>>) {
    const title = textOf(input.title).replace(/\s+/g, ' ').slice(0, 80)
    const script = textOf(input.script)
    if (title === '' || script === '') return 'Error: title and script are needed.'
    const when = paceOf(input, yield* Clock.currentTimeMillis)
    if (typeof when === 'string') return when
    const refused = yield* lookouts.refused({ threadId, script, stays: null })
    if (refused !== null) return `Error: ${refused}`
    const { next: wanted, pace } = when
    const all = Option.getOrThrow(yield* Stream.runHead(lookouts.all))
    const other = all.find((lookout) => lookout.threadId === threadId)
    const often = paceText(pace)
    const until = `${moment(wanted)} (in ${distance(wanted - (yield* Clock.currentTimeMillis))})`
    const answer = yield* threads.askUser(threadId, {
      title: often ? `Keep an eye on “${title}” ${often}?` : `Look at “${title}” again?`,
      detail: script,
      reason: [
        `The app runs this now, next ${until}${often ? ', and so on' : ''}. It won’t ask again, also if what the script calls has changed.`,
        ...(other ? [`Replaces “${other.title}”.`] : []),
      ].join('\n'),
    })
    if (answer === null)
      return 'Error: the user was not asked, as they aren’t there or this chat’s turn had ended, so nothing was set. Say in your report that this is still wanted.'
    if (isRefusal(answer)) return `The user declined this and said: ${answer.because}`
    if (answer !== 'accept') return 'The user said no. Don’t ask again unless they want it.'
    const seen = yield* lookouts.look({ threadId, script, stays: null })
    if (seen._tag === 'Trouble') return `Error: nothing was set, as it couldn’t look: ${seen.why}`
    const { rows } = seen
    const now = yield* Clock.currentTimeMillis
    // The user may have taken long to agree.
    const next = wanted > now ? wanted : nextLook(pace, now)
    if (next === null) return `Error: nothing was set, as that time has passed. It is ${localTime(now)} now.`
    const lookout: Lookout = {
      ...{ threadId, title, script, pace, next, rows, stays: null, gone: [], trouble: null, seenAt: now },
      emptySince: rows.length === 0 ? now : null,
    }
    yield* lookouts.save(lookout, other?.script ?? null)
    const list = rows.map(({ details, name }) => `\n${name}\t${details}`).join('')
    return `It looked: ${leftText(lookout)}. The next look is at ${localTime(next)}, and tells the user, not you. There is nothing to wait for.${list}`
  })
})
