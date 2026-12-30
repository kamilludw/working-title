import type { BusyChat } from '../shared/host.ts'
import { momentOf } from '../shared/obstacleText.ts'

/** What the icon in the menu bar shows. */
export interface TrayState {
  /** How many chats need the user: a dot, and the number on the Dock icon. */
  readonly waiting: number
  /** Whether a flame takes the place of the prompt. */
  readonly burns: boolean
  readonly tip: string
}

/** `goesOnAt` is when the next chat goes on by itself. */
export const trayOf = (chats: ReadonlyArray<BusyChat>, goesOnAt: number | null): TrayState => {
  const waiting = chats.filter(({ needsYou }) => needsYou).length
  const working = chats.filter(({ needsYou, works }) => works && !needsYou).length
  const counts = [
    ...(waiting > 0 ? [`${waiting} ${waiting === 1 ? 'needs' : 'need'} you`] : []),
    ...(working > 0 ? [`${working} working`] : []),
  ]
  return {
    waiting,
    burns: chats.some(({ works }) => works),
    tip: counts.join(' · ') || (goesOnAt === null ? 'Hearthside' : `Goes on at ${momentOf(goesOnAt)}`),
  }
}
