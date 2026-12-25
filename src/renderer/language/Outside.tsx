import { EditorView } from '@codemirror/view'
import { useAtomValue } from '@effect/atom-react'
import { useLayoutEffect, useRef } from 'react'
import type { Place } from '../../shared/domain.ts'
import type { Definition } from '../../shared/rpc/language.ts'
import { shorten } from '../files/links.ts'
import { openReadOnly } from '../files/readOnly.ts'
import { folderAtom } from '../files/state.ts'
import { IconButton } from '../Icon.tsx'
import { offsetIn } from './documents.ts'

export type OutsideFile = Extract<Definition, { readonly _tag: 'Outside' }>

/** A definition in a file outside the place's folder, to read. It is over the file that led there, not a file of its own. */
export const Outside = (props: { readonly place: Place; readonly file: OutsideFile; readonly onClose: () => void }) => {
  const { file, onClose, place } = props
  const folder = useAtomValue(folderAtom(place))
  const parent = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (!parent.current) return
    const { path, position, text } = file
    const { close, view } = openReadOnly(parent.current, path, text)
    const at = offsetIn(view.state.doc, position)
    view.dispatch({ selection: { anchor: at }, effects: EditorView.scrollIntoView(at, { y: 'center' }) })
    view.focus()
    return close
  }, [file])
  return (
    <section
      aria-label="Definition"
      className="flex min-h-0 flex-1 flex-col"
      onKeyDown={(event) => {
        // The editor's own search takes it first.
        if (event.key !== 'Escape' || event.defaultPrevented) return
        event.preventDefault()
        onClose()
      }}
    >
      <div className="flex h-8 shrink-0 items-center gap-3 border-b border-line pr-2 pl-3 text-xs">
        <span className="min-w-0 truncate" title={file.path}>
          {shorten(folder, file.path)}
        </span>
        <span className="flex-1 text-muted">Read-only</span>
        <IconButton icon="close" label="Close the definition" onClick={onClose} />
      </div>
      <div ref={parent} className="min-h-0 flex-1" />
    </section>
  )
}
