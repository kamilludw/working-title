import { momentOf } from './obstacleText.ts'

/** How long an agent is kept going when the user gave no time. */
export const NIGHT = 12 * 3_600_000

/** What isn't the user's own request: a question on the side, a command, code, and what somebody else said. */
const NOT_SAID =
  /(?<![\s\S])(?:!|\s*\/btw\s)[\s\S]*|```[\s\S]*?(?:```|$(?![\s\S]))|`[^`\n]*`|“[^”]*”|"[^"\n]*"|^\s*>.*$/gm
/** Where a request begins. In “the spinner should keep going” it is about something else. */
const START = String.raw`(?:^|[.,;:!?()–—\n-]\s*|\b(?:and|then|but|please|just|so|now|also|you to|you (?:should|can|must|may|could))\s+)`
const REQUEST = new RegExp(
  `${START}(?:(keep going|(?:don['’]t|do not) stop until)|work|continue)\\b((?:[^.!?\\n]|[.!?](?=\\S))*)`,
  'gi',
)
/** From here on a sentence is about something that works, runs or waits itself. */
const ABOUT_ELSE = /\b(?:that|which|who|where|when|if|because|since|unless|runs?|waits?|lasts?)\b.*$/i
const NUMBERS = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve']
const LENGTH = new RegExp(
  String.raw`\bfor (?:(?:about|another|the next) )?(\d+(?:[.,]\d+)?|half an|an?|${NUMBERS.join('|')}) ?(hours?|hrs?|h|minutes?|mins?|m)\b`,
  'i',
)
const TIME =
  /\b(?:until|till?) (?:about |around )?(tomorrow (?:morning )?(?:at )?)?(?:(\d{1,2})(?!\d)(?:([:.])(\d\d)(?!\d))?(?: ?([ap])\.?m\b\.?)?( o['’]clock)?|(noon|midnight))( (?:in the|this|tomorrow) (?:morning|afternoon|evening)| tonight| tomorrow)?/i
/** What can come after a bare number that is a time. In “until 10 tests pass” it is none. */
const AFTER_TIME = /^ *(?:$|[.,;:!?)\n–—-](?!\d)|(?:and|then|but|or|while|please|in case|(?:\w+ )?time)\b)/i
/** Only the next day is understood. */
const OTHER_DAY = /^ (?:on |next )?(?:mon|tues|wednes|thurs|fri|satur|sun)day\b/i

const countOf = (word: string) => {
  if (/^\d/.test(word)) return Number(word.replace(',', '.'))
  if (word === 'half an') return 0.5
  return Math.max(NUMBERS.indexOf(word) + 1, 1)
}

const timeIn = (text: string, now: number): number | null => {
  const length = LENGTH.exec(text)
  if (length) {
    const [, count = '', unit = ''] = length
    const many = countOf(count.toLowerCase())
    return many === 0 ? null : now + many * (unit.toLowerCase().startsWith('h') ? 3_600_000 : 60_000)
  }
  const time = TIME.exec(text)
  if (!time) return null
  const [all, before, digits, mark, minutes = '0', half, oClock, name, after = ''] = time
  const rest = text.slice(time.index + all.length)
  const isClear = mark === ':' || half !== undefined || oClock !== undefined || name !== undefined || after !== ''
  if (OTHER_DAY.test(rest) || !(isClear || AFTER_TIME.test(rest))) return null
  const hour = name ? (name.toLowerCase() === 'noon' ? 12 : 0) : Number(digits)
  if (hour > 23 || Number(minutes) > 59 || (half && (hour === 0 || hour > 12))) return null
  // Tonight, 12 to 4 are already the next day.
  const isNight = !half && / tonight$/i.test(after) && (hour === 12 || hour < 5)
  const isLate = half ? half.toLowerCase() === 'p' : !isNight && / (?:afternoon|evening|tonight)$/i.test(after)
  const isMidnight = hour === 12 && !name && (isNight || half?.toLowerCase() === 'a')
  const hours = isMidnight ? 0 : isLate && hour < 12 ? hour + 12 : hour
  const start = new Date(now)
  // Through the calendar rather than by adding 24 hours, which is wrong when the clocks change.
  const on = (day: number) =>
    new Date(start.getFullYear(), start.getMonth(), start.getDate() + day, hours, Number(minutes)).getTime()
  const isTomorrow = before !== undefined || / tomorrow\b/i.test(after)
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
/** `asksFirst`: whether the agent is Claude, or may be. */
export const keepGoingTitle = (until: number | null, isFree: boolean, asksFirst: boolean) =>
  `Sends the agent on after each turn until nothing is left or 90% of the week’s plan is used${until === null ? ', for 12 hours at most' : ''}. ${asksFirst ? 'What Claude asks waits for ten minutes, at the start for five, then it goes on without you' : 'Its questions wait for you'}${isFree ? '' : asksFirst ? '. Requests for permission wait, so a night needs Full access' : ', so a night needs Full access'}${until === null ? '' : '. If it is done half an hour early or more, another agent looks for one bug in the changes, in a git project with a check and tests it can run'}`
