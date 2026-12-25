/** So long at most is a change only in Chromium's memory, in milliseconds. */
const PATIENCE = 1_000
let isDue = false

/** Keeps a text for the next start in the browser's storage, or removes it with null. */
export const keep = (key: string, text: string | null) => {
  try {
    if (text === null) localStorage.removeItem(key)
    else localStorage.setItem(key, text)
  } catch {
    // The storage is full. What was kept before stays, and the new text is still in the window until the app quits.
    return
  }
  if (isDue) return
  isDue = true
  // Chromium by itself writes it to the disk up to a minute later, and a crash would lose that.
  setTimeout(() => {
    isDue = false
    window.bridge.flushStorage()
  }, PATIENCE)
}

/** Removes all that is kept for a chat or project that is gone, by its id. */
export const forget = (id: string) => {
  const keys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index) ?? '')
  for (const key of keys) if (key.includes(id)) keep(key, null)
}
