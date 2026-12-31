import { useAtomValue } from '@effect/atom-react'
import { AsyncResult, Atom } from 'effect/reactivity'
import { createContext, type ReactNode, useContext, useMemo } from 'react'
import { hashesIn } from '../shared/commitHash.ts'
import type { ItemStatus, Place } from '../shared/domain.ts'
import type { NamedCommit } from '../shared/rpc/history.ts'
import { age } from './ages.ts'
import { Backend } from './backend.ts'
import { InLink } from './files/FileLink.tsx'
import { useShowCommit } from './history.ts'
import { placeAtom } from './ui.ts'

const NONE: ReadonlyArray<NamedCommit> = []
const noneAtom = Atom.make(NONE)
const namedAtom = Atom.family((of: { readonly place: Place; readonly hashes: ReadonlyArray<string> }) => {
  const found = Backend.query('FindCommits', of)
  return Atom.make((get) => AsyncResult.getOrElse(get(found), () => NONE)).pipe(Atom.setIdleTTL('1 minute'))
})

/** The commits that an agent's text names, for `Prose` to make links of. */
export const CommitsContext = createContext(NONE)
/** Looks for the commits in what an agent said, once that is complete. */
export const WithCommits = (props: {
  readonly text: string
  readonly status: ItemStatus
  readonly children: ReactNode
}) => {
  const { status, text } = props
  const place = useAtomValue(placeAtom)
  const hashes = useMemo(() => (status === 'running' ? [] : hashesIn(text)), [status, text])
  const commits = useAtomValue(place === null || hashes.length === 0 ? noneAtom : namedAtom({ place, hashes }))
  return <CommitsContext value={commits}>{props.children}</CommitsContext>
}

const Shown = (props: { readonly place: Place; readonly named: NamedCommit; readonly children: ReactNode }) => {
  const { at, commit, subject } = props.named
  const show = useShowCommit(props.place)
  return (
    <button
      type="button"
      title={`${subject}, ${age(at)}`}
      className="cursor-pointer text-accent hover:underline"
      onClick={() => show(commit, null)}
    >
      <InLink value>{props.children}</InLink>
    </button>
  )
}

/** The hash of a commit. A click shows that in Changes. */
export const CommitLink = (props: { readonly commit: string; readonly children: ReactNode }) => {
  const place = useAtomValue(placeAtom)
  const named = useContext(CommitsContext).find(({ commit }) => commit === props.commit)
  return place === null || !named ? (
    props.children
  ) : (
    <Shown place={place} named={named}>
      {props.children}
    </Shown>
  )
}
