import { Semaphore } from 'effect'

const turns = new Map<string, Semaphore.Semaphore>()
/** Git refuses to work twice at a time in one folder, so whatever changes something there waits for its turn. */
export const turnOf = (root: string) => {
  const turn = turns.get(root) ?? Semaphore.makeUnsafe(1)
  turns.set(root, turn)
  return turn
}
