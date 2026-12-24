/** Keeps the Mac from going to sleep while a chat works, but never empties the battery for it. */
export const makeAwake = (power: {
  /** Returns what `letGo` needs. */
  readonly hold: () => number
  readonly letGo: (id: number) => void
  readonly isOnBattery: () => boolean
}) => {
  let isOn = false
  let isWorking = false
  let held: number | null = null

  /** Again when the power has changed. */
  const look = () => {
    const isWanted = isOn && isWorking && !power.isOnBattery()
    if (isWanted) held ??= power.hold()
    else if (held !== null) {
      power.letGo(held)
      held = null
    }
  }
  return {
    look,
    setOn: (on: boolean) => {
      isOn = on
      look()
    },
    setWorking: (working: boolean) => {
      isWorking = working
      look()
    },
  }
}
