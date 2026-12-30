import { RegistryContext, useAtomValue } from '@effect/atom-react'
import { Effect } from 'effect'
import { createContext, type ReactNode, useContext } from 'react'
import type { Place } from '../../shared/domain.ts'
import { isPage, type Written } from '../../shared/rpc/files.ts'
import { askForFocus } from '../areas.ts'
import { useCall } from '../call.ts'
import { Icon } from '../Icon.tsx'
import { openFile } from '../openFile.ts'
import { placeAtom, showPanelAtom } from '../ui.ts'
import { candidates, fileIn, type Location, relativeTo, shorten } from './links.ts'
import { browsingAtom, folderAtom, quickOpenAtom, writtenAtom } from './state.ts'

/** The folder that links in a text start from, when that isn't the place's. */
export const LinkBase = createContext('')

/** Whether the text is in a link already: a link can't hold another. */
export const InLink = createContext(false)

interface LinkTo {
  readonly text: string
  /** Whether `text` is known to be the address of something, not a word that may be a file's name. */
  readonly isAddress?: boolean
  /** Where it stands by itself, not in a line of text that wraps. */
  readonly className?: string
  readonly children: ReactNode
}

const LinkButton = (props: {
  readonly path: string
  readonly className?: string | undefined
  readonly onOpen: () => void
  readonly children: ReactNode
}) => (
  <button
    type="button"
    title={`Open ${props.path}`}
    className={`cursor-pointer text-left text-accent hover:underline ${props.className ?? ''}`}
    onClick={props.onOpen}
  >
    <InLink value>{props.children}</InLink>
  </button>
)

/** After a link to a page. Smaller than an `IconButton`, which would push the lines of a text apart. */
const PageButton = (props: { readonly path: string; readonly onOpen: () => void }) =>
  isPage(props.path) && (
    <button
      type="button"
      aria-label={`Open ${props.path} in browser`}
      title="Open in browser"
      className="ml-1 cursor-pointer align-[-2px] text-muted hover:text-text"
      onClick={props.onOpen}
    >
      <Icon name="globe" />
    </button>
  )

const PlaceLink = (props: LinkTo & { readonly place: Place }) => {
  const { place } = props
  const registry = useContext(RegistryContext)
  const call = useCall()
  const base = useContext(LinkBase)
  const folder = useAtomValue(folderAtom(place))
  const own =
    base === '' || props.text.startsWith('/') ? null : fileIn(folder, `${base}/${props.text}`, props.isAddress)
  const location = own ?? fileIn(folder, props.text, props.isAddress)
  if (location === null) return props.children
  /** The user chooses where several files can be meant. */
  const withFile = ({ line, path }: Location, use: (path: string) => void) =>
    call((client) =>
      client('ListFiles', { place }).pipe(
        Effect.tap((files) =>
          Effect.sync(() => {
            const [first = path, ...others] = candidates(files.split('\0'), path)
            if (others.length === 0) use(first)
            else registry.set(quickOpenAtom, line === undefined ? path : `${path}:${line}`)
          }),
        ),
      ),
    )
  const openPage = (path: string) => void call((client) => client('OpenOutside', { place, path }))
  return (
    <>
      <LinkButton
        path={location.path}
        className={props.className}
        onOpen={() => withFile(location, (path) => openFile(place, path, location.line))}
      >
        {props.children}
      </LinkButton>
      {/* What stands by itself has no room for it. */}
      {props.className === undefined && <PageButton path={location.path} onOpen={() => withFile(location, openPage)} />}
    </>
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

/** The same for the file of a change that an agent made, which can also be outside that folder. */
export const WrittenLink = (props: {
  readonly path: string
  readonly of: Written
  readonly place: Place
  readonly children: ReactNode
}) => {
  const { children, of, path, place } = props
  const registry = useContext(RegistryContext)
  const call = useCall()
  const folder = useAtomValue(folderAtom(place))
  if (folder === '' || !path.startsWith('/') || relativeTo(folder, path) !== null)
    return (
      <FileLink isAddress text={path}>
        {children}
      </FileLink>
    )
  const open = () => {
    const mayFocus = askForFocus()
    return call((client) =>
      client('ReadWritten', of).pipe(
        Effect.tap((file) =>
          Effect.sync(() => {
            registry.set(writtenAtom, { ...file, folder, of, mayFocus })
            registry.set(browsingAtom, false)
            registry.set(showPanelAtom, 'files')
          }),
        ),
      ),
    )
  }
  return (
    <>
      <LinkButton path={path} onOpen={open}>
        {children}
      </LinkButton>
      <PageButton path={path} onOpen={() => void call((client) => client('OpenWritten', of))} />
    </>
  )
}
