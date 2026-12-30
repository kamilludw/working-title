import { useEffect, useState } from 'react'

/** Whether a moment has come. */
export const useIsOver = (at: number | null) => {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (at === null || at <= now) return
    // Not one long wait: that would be late after the computer slept.
    const timer = setInterval(() => setNow(Date.now()), Math.min(5_000, at - now))
    return () => clearInterval(timer)
  }, [at, now])
  return at !== null && at <= now
}
