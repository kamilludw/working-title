import { Atom } from 'effect/reactivity'
import { keep } from './storage.ts'

const read = <A>(key: string, otherwise: A): A => {
  try {
    const saved = localStorage.getItem(key)
    return saved === null ? otherwise : (JSON.parse(saved) as A)
  } catch {
    return otherwise
  }
}
/** State of the window that is still there after a restart. */
export const saved = <A>(key: string, otherwise: A, isKnown: (value: A) => boolean = () => true) =>
  Atom.writable(
    () => {
      const value = read(key, otherwise)
      return isKnown(value) ? value : otherwise
    },
    (context, value: A) => {
      context.setSelf(value)
      const text = JSON.stringify(value)
      keep(key, text === JSON.stringify(otherwise) ? null : text)
    },
  ).pipe(Atom.keepAlive)
