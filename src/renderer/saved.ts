import { Atom } from 'effect/reactivity'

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
      if (value === otherwise) return localStorage.removeItem(key)
      try {
        localStorage.setItem(key, JSON.stringify(value))
      } catch {
        // The browser's storage is full. The value is still here until the app quits.
      }
    },
  ).pipe(Atom.keepAlive)
