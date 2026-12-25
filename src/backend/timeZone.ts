/**
 * Looks up the time zone of the Mac again, for all of this process: Node does so only once, or when `TZ` changes. Both
 * in one go, or what starts meanwhile would get it. Formatters made earlier keep the old one.
 */
export const refreshTimeZone = () => {
  // The user's own.
  if (process.env.TZ !== undefined) return
  process.env.TZ = 'UTC'
  delete process.env.TZ
}
