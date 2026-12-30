/** `Sat, 26 Dec 2026, 02:10` */
export const moment = (at: number) =>
  new Date(at).toLocaleString('en-GB', {
    ...{ weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' },
    ...{ hour: '2-digit', minute: '2-digit' },
  })
/** As the tools take it. */
export const localTime = (at: number) => {
  const date = new Date(at)
  return new Date(at - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}

/** `3 h 20 min`: a wrong time is easier to see as how long it is until then. */
export const distance = (ms: number) => {
  const minutes = Math.max(1, Math.round(ms / 60_000))
  if (minutes < 60) return `${minutes} min`
  const [hours, rest] = [Math.floor(minutes / 60), minutes % 60]
  if (hours >= 48) return `${Math.round(hours / 24)} days`
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`
}

/** Ten years, in minutes. */
const LONGEST = 10 * 365 * 24 * 60

/** What an agent asked for, or what is wrong with it. It often doesn't know what time it is, so the app does the sum. */
export const timeOf = (input: Readonly<Record<string, unknown>>, now: number): number | string => {
  const at = typeof input.at === 'string' ? input.at.trim() : ''
  const { minutes } = input
  if (at !== '' && typeof minutes === 'number') return 'Error: give at or minutes, not both.'
  if (typeof minutes === 'number' && minutes >= 1 && minutes <= LONGEST) return now + minutes * 60_000
  // Without a time, a date would be that of London.
  const time = /^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(at) ? new Date(at).getTime() : Number.NaN
  if (Number.isNaN(time)) return 'Error: give minutes from now, or at like 2026-12-31T09:30.'
  return time > now ? time : `Error: that has passed. It is ${localTime(now)} now.`
}
