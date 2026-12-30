/** With a full battery, macOS can report battery for seconds, again and again. */
const PATIENCE = 60_000
const EVERY = 60_000
/** With so much left, in percent, the Mac may sleep. */
const LEAST = 20

/** In percent. `null` when it can't be read, `unread` until the first answer. */
type Charge = number | null | 'unread'

/** Of what `pmset -g batt` says. Null when it names no battery. */
export const chargeIn = (said: string) => {
  const percent = /(\d+)%;/.exec(said)?.[1]
  return percent === undefined ? null : Number(percent)
}

/** What there is to stay awake for. */
export interface ToDo {
  /** How many chats have an agent at work. */
  readonly chats: number
  /** Whether anything goes on by itself, also what only waits for its moment. */
  readonly working: boolean
  /** The same, but only when something is done now. */
  readonly onBattery: boolean
}

/** Keeps the Mac from going to sleep while a chat works, but never empties the battery for it. */
export const makeAwake = (power: {
  /** Returns what `letGo` needs. */
  readonly hold: () => number
  readonly letGo: (id: number) => void
  readonly isOnBattery: () => boolean
  /** In percent. Null when it can't be read. */
  readonly charge: () => Promise<number | null>
  /** Tells that so many chats stop when the Mac sleeps, with the charge if that is why. */
  readonly warn: (chats: number, charge: number | null) => void
  /** That is no longer so. */
  readonly calm: () => void
}) => {
  let isOn = false
  let toDo: ToDo = { chats: 0, working: false, onBattery: false }
  let held: number | null = null
  let charge: Charge = 'unread'
  /** Runs while something is done on battery. */
  let reading: ReturnType<typeof setInterval> | null = null
  /** Runs, and is then kept, for as long as chats work on battery. */
  let patience: ReturnType<typeof setTimeout> | null = null
  let isLong = false
  /** Once for each time on battery. */
  let hasWarned = false

  const read = async () => {
    const mine = reading
    const now = await power.charge()
    if (reading !== mine) return
    charge = now
    look()
  }
  const follow = (isWanted: boolean) => {
    if (isWanted && reading === null) {
      reading = setInterval(read, EVERY)
      void read()
    } else if (!isWanted && reading !== null) {
      clearInterval(reading)
      reading = null
      charge = 'unread'
    }
  }
  const warnLater = (isWanted: boolean) => {
    if (isWanted)
      patience ??= setTimeout(() => {
        isLong = true
        look()
      }, PATIENCE)
    else if (patience !== null) {
      clearTimeout(patience)
      patience = null
      isLong = false
      power.calm()
    }
  }

  /** Again when the power has changed. */
  const look = () => {
    const isOnBattery = power.isOnBattery()
    if (!isOnBattery) hasWarned = false
    follow(isOn && toDo.onBattery && isOnBattery)
    const isEnough = charge === 'unread' || (charge !== null && charge > LEAST)
    const isWanted = isOn && (isOnBattery ? toDo.onBattery && isEnough : toDo.working)
    if (isWanted) held ??= power.hold()
    else if (held !== null) {
      power.letGo(held)
      held = null
    }
    warnLater(isOn && toDo.chats > 0 && toDo.onBattery && isOnBattery)
    if (!isLong || held !== null || hasWarned) return
    hasWarned = true
    power.warn(toDo.chats, charge === 'unread' ? null : charge)
  }
  return {
    look,
    setOn: (on: boolean) => {
      isOn = on
      look()
    },
    setToDo: (next: ToDo) => {
      toDo = next
      look()
    },
  }
}
