/** With a full battery, macOS can report battery for seconds, again and again. */
const PATIENCE = 60_000

/** Keeps the Mac from going to sleep while a chat works, but never empties the battery for it. */
export const makeAwake = (power: {
  /** Tells that so many chats stop when the Mac sleeps. */
  readonly warn: (chats: number) => void
  /** That is no longer so. */
  readonly calm: () => void
  /** Returns what `letGo` needs. */
  readonly hold: () => number
  readonly letGo: (id: number) => void
  readonly isOnBattery: () => boolean
}) => {
  let isOn = false
  let isWorking = false
  /** How many chats have an agent at work. */
  let atWork = 0
  let held: number | null = null
  /** Runs, and is then kept, for as long as chats work on battery. */
  let patience: ReturnType<typeof setTimeout> | null = null
  /** Once for each time on battery. */
  let hasWarned = false

  /** Again when the power has changed. */
  const look = () => {
    const isWanted = isOn && isWorking && !power.isOnBattery()
    if (isWanted) held ??= power.hold()
    else if (held !== null) {
      power.letGo(held)
      held = null
    }
    const isOnBattery = power.isOnBattery()
    if (!isOnBattery) hasWarned = false
    if (isOn && atWork > 0 && isOnBattery) patience ??= setTimeout(warn, PATIENCE)
    else if (patience !== null) {
      clearTimeout(patience)
      patience = null
      power.calm()
    }
  }
  const warn = () => {
    if (hasWarned) return
    hasWarned = true
    power.warn(atWork)
  }
  return {
    look,
    setOn: (on: boolean) => {
      isOn = on
      look()
    },
    /** `working` is whether anything goes on by itself, also what is no agent's work. */
    setWorking: (chats: number, working: boolean) => {
      atWork = chats
      isWorking = working
      look()
    },
  }
}
