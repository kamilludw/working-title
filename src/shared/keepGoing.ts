import { momentOf } from './obstacleText.ts'

/** How long an agent is kept going when the user gave no time. */
export const NIGHT = 12 * 3_600_000

/** What isn't the user's own request: code, and what somebody else said. */
const NOT_SAID = /```[\s\S]*?(?:```|$(?![\s\S]))|`[^`\n]*`|“[^”]*”|"[^"\n]*"|^\s*>.*$/gm
/** Where a request begins. In “the spinner should keep going” it is about something else. */
const START = String.raw`(?:^|[.,;:!?()–—\n-]\s*|\b(?:and|then|but|please|just|so|now|also|you to|you (?:should|can|must|may|could))\s+)`
const REQUEST = new RegExp(
  `${START}(?:(keep going|(?:don['’]t|do not) stop until)|work|continue)\\b((?:[^.!?\\n]|[.!?](?=\\S))*)`,
  'gi',
)
/** From here on a sentence is about something that works, runs or waits itself. */
const ABOUT_ELSE = /\b(?:that|which|who|where|when|if|because|since|unless|runs?|waits?|lasts?)\b.*$/i
const LENGTH = /\bfor (?:(?:about|another|the next) )?(\d+(?:[.,]\d+)?|an?|one) ?(hours?|hrs?|h|minutes?|mins?|m)\b/i
const TIME =
  /\b(?:until|till?) (?:about |around )?(tomorrow (?:morning )?(?:at )?)?(?:(\d{1,2})(?:[:.](\d\d))? ?([ap])?(?:\.?m\b\.?)?(?: o['’]clock)?|(noon|midnight))( in the (?:afternoon|evening)| tonight| in the morning| tomorrow)?(?= *(?:$|[.,;:!?)\n–—-](?!\d)|\b(?:and|then|but|or|while)\b))/i

const timeIn = (text: string, now: number): number | null => {
  const length = LENGTH.exec(text)
  if (length) {
    const [, count = '', unit = ''] = length
    const many = /^\d/.test(count) ? Number(count.replace(',', '.')) : 1
    return many === 0 ? null : now + many * (unit.toLowerCase().startsWith('h') ? 3_600_000 : 60_000)
  }
  const time = TIME.exec(text)
  if (!time) return null
  const [, before, digits, minutes = '0', half, name, after = ''] = time
  const hour = name ? (name.toLowerCase() === 'noon' ? 12 : 0) : Number(digits)
  if (hour > 23 || Number(minutes) > 59 || (half && (hour === 0 || hour > 12))) return null
  const isLate = half ? half.toLowerCase() === 'p' : / (?:afternoon|evening|tonight)$/i.test(after)
  const hours = isLate && hour < 12 ? hour + 12 : half?.toLowerCase() === 'a' && hour === 12 ? 0 : hour
  const start = new Date(now)
  // Through the calendar rather than by adding 24 hours, which is wrong when the clocks change.
  const on = (day: number) =>
    new Date(start.getFullYear(), start.getMonth(), start.getDate() + day, hours, Number(minutes)).getTime()
  const isTomorrow = before !== undefined || / tomorrow$/i.test(after)
  return isTomorrow || on(0) <= now ? on(1) : on(0)
}

/**
 * Whether a message asks the agent to keep going, and until when, null without a time. Null when it doesn't. “Work” and
 * “continue” only do with a time.
 */
export const keepGoingIn = (text: string, now: number): { readonly until: number | null } | null => {
  const asked = [...text.replace(NOT_SAID, ' “” ').matchAll(REQUEST)].map(([, isPlain, rest = '']) => ({
    isPlain: isPlain !== undefined,
    until: timeIn(`${/until$/i.test(isPlain ?? '') ? 'until' : ''}${rest.replace(ABOUT_ELSE, '')}`, now),
  }))
  const timed = asked.find(({ until }) => until !== null)
  if (timed) return { until: timed.until }
  return asked.some(({ isPlain }) => isPlain) ? { until: null } : null
}

/** As the switch says it. */
export const keepGoingLabel = (until: number | null) => `Keep going${until === null ? '' : ` until ${momentOf(until)}`}`
