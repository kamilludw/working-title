import { RegistryContext, useAtomValue } from '@effect/atom-react'
import { Effect } from 'effect'
import { createContext, type ReactNode, useContext } from 'react'
import type { Place } from '../../shared/domain.ts'
import { useCall } from '../call.ts'
import { openFile } from '../openFile.ts'
import { placeAtom } from '../ui.ts'
import { candidates, fileIn, type Location, shorten } from './links.ts'
import { folderAtom, quickOpenAtom } from './state.ts'

/** The folder that links in a text start from, when that isn't the place's. */
export const LinkBase = createContext('')

/** Whether the text is in a link already: a link can't hold another. */
export const InLink = createContext(false)

interface LinkTo {
  readonly text: string
  /** Where it stands by itself, not in a line of text that wraps. */
  readonly className?: string
  readonly children: ReactNode
}

const PlaceLink = (props: LinkTo & { readonly place: Place }) => {
  const { place } = props
  const registry = useContext(RegistryContext)
  const call = useCall()
  const base = useContext(LinkBase)
  const folder = useAtomValue(folderAtom(place))
  const own = base === '' || props.text.startsWith('/') ? null : fileIn(folder, `${base}/${props.text}`)
  const location = own ?? fileIn(folder, props.text)
  if (location === null) return props.children
  const open = ({ line, path }: Location) =>
    call((client) =>
      client('ListFiles', { place }).pipe(
        Effect.tap((files) =>
          Effect.sync(() => {
            const [first = path, ...others] = candidates(files.split('\0'), path)
            if (others.length === 0) openFile(place, first, line)
            else registry.set(quickOpenAtom, line === undefined ? path : `${path}:${line}`)
          }),
        ),
      ),
    )
  return (
    <button
      type="button"
      title={`Open ${location.path}`}
      className={`cursor-pointer text-left text-accent hover:underline ${props.className ?? ''}`}
      onClick={() => open(location)}
    >
      <InLink value>{props.children}</InLink>
    </button>
  )
}

const PlaceText = (props: { readonly place: Place; readonly children: string }) =>
  shorten(useAtomValue(folderAtom(props.place)), props.children)

/** Whose files are in a text, when that isn't the open chat. */
export const PlaceContext = createContext<Place | null>(null)

/** A text in which the files of the chat's folder have short paths. */
export const ShortPaths = (props: { readonly children: string }) => {
  const opened = useAtomValue(placeAtom)
  const place = useContext(PlaceContext) ?? opened
  return place === null ? props.children : <PlaceText place={place}>{props.children}</PlaceText>
}

/** `children`, as a link when `text` is the path of a file in the open chat's folder. */
export const FileLink = (props: LinkTo) => {
  const place = useAtomValue(placeAtom)
  const inLink = useContext(InLink)
  return place === null || inLink ? props.children : <PlaceLink place={place} {...props} />
}
