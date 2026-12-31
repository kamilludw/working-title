import { Atom } from 'effect/reactivity'
import text from '../../docs/new.md?raw'
import { saved } from './saved.ts'

/** Something new that the user can see or press. */
export interface Thing {
  readonly name: string
  readonly where: string
}

/** Null for one that was taken out again: it still counts. */
export const thingsIn = (text: string): ReadonlyArray<Thing | null> =>
  [...text.matchAll(/^-(?: (.+?): (.+))?$/gm)].map(([, name, where]) => (name && where ? { name, where } : null))

/** The newest first. `shown`: how many of them the user has seen. */
export const newSince = (things: ReadonlyArray<Thing | null>, shown: number) =>
  things
    .slice(shown)
    .flatMap((thing) => thing ?? [])
    .toReversed()

/** What the message box gets. */
export const takeOut = (things: ReadonlyArray<Thing>) =>
  [
    `Take ${things.length === 1 ? 'this' : 'these'} out of the app:`,
    ...things.map(({ name, where }) => `- ${name}: ${where}`),
  ].join('\n')

const THINGS = thingsIn(text)
/** Null before the first time, also for who used the app before it told. */
const shownAtom = saved<number | null>('new-shown', null)
export const newAtom = Atom.make((get) => newSince(THINGS, get(shownAtom) ?? 0))
export const seeNewAtom = Atom.writable(
  () => null,
  (context, _: undefined) => context.set(shownAtom, THINGS.length),
)
/** On a first install nothing is new. */
export const firstStartAtom = Atom.writable(
  () => null,
  (context, _: undefined) => {
    if (context.get(shownAtom) === null) context.set(shownAtom, THINGS.length)
  },
)
