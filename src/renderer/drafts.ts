import { Effect } from 'effect'
import { Atom } from 'effect/reactivity'
import type { Place } from '../shared/domain.ts'
import type { Commit } from '../shared/rpc/git.ts'
import { Backend } from './backend.ts'
import { messageAtom } from './changes.ts'
import { editsAtom } from './pullRequestAtoms.ts'

/** What an agent wrote, and what was there before, which the user can have back. */
export interface Drafted<A> {
  readonly before: A
  readonly written: A
}

/** Fills the commit box, also while the panel is closed. What the user wrote there is a hint. */
export const commitDraftAtom = Atom.family((place: Place) =>
  Backend.runtime
    .fn((what: { readonly amend: Commit | null; readonly all: boolean }, get) => {
      const before = get(messageAtom(place))
      return Backend.use((client) => client('DraftCommitMessage', { place, hint: before, ...what })).pipe(
        Effect.map((written): Drafted<string> => {
          get.set(messageAtom(place), written)
          return { before, written }
        }),
      )
    })
    .pipe(Atom.keepAlive),
)

/** Fills the form for a new pull request. */
export const pullRequestDraftAtom = Atom.family((of: { readonly place: Place; readonly branch: string }) =>
  Backend.runtime
    .fn((base: string, get) => {
      const before = get(editsAtom(of))
      const hint = [before.title, before.body].filter(Boolean).join('\n\n')
      return Backend.use((client) => client('DraftPullRequest', { place: of.place, base, hint })).pipe(
        Effect.map((text) => {
          const written = { ...before, ...text }
          get.set(editsAtom(of), written)
          return { before, written }
        }),
      )
    })
    .pipe(Atom.keepAlive),
)
