import { Atom } from 'effect/reactivity'

/** The time, every half a minute. */
export const nowAtom = Atom.make((get) => {
  const timer = setInterval(() => get.setSelf(Date.now()), 30_000)
  get.addFinalizer(() => clearInterval(timer))
  return Date.now()
})

/** The date, which only changes once a day. */
export const todayAtom = Atom.make((get) => new Date(get(nowAtom)).toDateString())
