import { useAtomSet, useAtomValue } from '@effect/atom-react'
import { useState } from 'react'
import { walkRows } from './arrows.ts'
import { IconButton } from './Icon.tsx'
import { useModal } from './useModal.ts'
import { newAtom, seeNewAtom, type Thing, takeOut } from './whatsNew.ts'

const FIRST = 7
const BUTTON = 'rounded border border-line px-2 py-0.5 hover:bg-line/60'

const List = (props: {
  readonly title: string
  readonly things: ReadonlyArray<Thing>
  readonly onTakeOut: ((text: string) => void) | null
  readonly onSeen: () => void
  readonly onClose: () => void
}) => {
  const { onTakeOut, things, title } = props
  const { close, dialog } = useModal(props.onClose)
  const [all, setAll] = useState(false)
  const [out, setOut] = useState<ReadonlyArray<Thing>>([])
  const toggle = (thing: Thing) =>
    setOut(
      out.includes(thing)
        ? out.filter((one) => one !== thing)
        : things.filter((one) => one === thing || out.includes(one)),
    )
  return (
    <dialog
      {...dialog}
      aria-label="What is new"
      onKeyDown={walkRows}
      className="m-auto max-h-[85vh] w-[min(40rem,92vw)] overflow-y-auto rounded-xl border border-line bg-panel p-0 text-text shadow-2xl backdrop:bg-black/20"
    >
      <header data-row className="sticky top-0 flex items-center border-b border-line bg-panel py-2 pr-3 pl-5">
        <h2 className="flex-1 font-semibold">{title}</h2>
        <IconButton
          icon="close"
          label="Don’t show again"
          title="Don’t show again"
          onClick={() => {
            close()
            props.onSeen()
          }}
        />
      </header>
      <ul className="space-y-1 py-2 pr-3 pl-5">
        {(all ? things : things.slice(0, FIRST)).map((thing) => (
          <li
            key={thing.name}
            data-row
            className={`flex min-h-7 items-center gap-3 rounded ${out.includes(thing) ? 'text-muted line-through' : ''}`}
            onKeyDown={({ key }) => key === 'Backspace' && onTakeOut && toggle(thing)}
          >
            <span className="flex min-w-0 flex-1 flex-wrap gap-x-4">
              <span className="w-48">{thing.name}</span>
              <span className="min-w-0 flex-1 basis-60 text-muted">{thing.where}</span>
            </span>
            {onTakeOut && (
              <IconButton
                icon="trash"
                label={`Take out ${thing.name}`}
                title="Take it out (⌫)"
                aria-pressed={out.includes(thing)}
                onClick={() => toggle(thing)}
              />
            )}
          </li>
        ))}
      </ul>
      {((!all && things.length > FIRST) || out.length > 0) && (
        <footer data-row className="flex items-center gap-2 pr-3 pb-3 pl-5">
          {!all && things.length > FIRST && (
            <button type="button" className={BUTTON} onClick={() => setAll(true)}>
              {things.length - FIRST} more
            </button>
          )}
          {onTakeOut && out.length > 0 && (
            <button
              type="button"
              title="Puts it in the message box"
              className={`ml-auto ${BUTTON}`}
              onClick={() => {
                close()
                onTakeOut(takeOut(out))
              }}
            >
              Ask to take out {out.length}
            </button>
          )}
        </footer>
      )}
    </dialog>
  )
}

/** One line for what came since the user last looked. `onTakeOut`: null without the app's own project. */
export const WhatsNew = ({ onTakeOut }: { readonly onTakeOut: ((text: string) => void) | null }) => {
  const things = useAtomValue(newAtom)
  const see = useAtomSet(seeNewAtom)
  const [open, setOpen] = useState(false)
  if (things.length === 0) return null
  const title = `New: ${things.length === 1 ? '1 thing' : `${things.length} things`}`
  return (
    <div data-row className="flex items-center pt-1 pr-2 pl-4">
      <button
        type="button"
        aria-haspopup="dialog"
        className="min-w-0 flex-1 truncate rounded text-left text-xs text-muted hover:text-text"
        onClick={() => setOpen(true)}
      >
        {title}
      </button>
      <IconButton icon="close" label="Don’t show what is new" title="Don’t show again" onClick={() => see(undefined)} />
      {open && (
        <List
          title={title}
          things={things}
          onTakeOut={onTakeOut}
          onSeen={() => see(undefined)}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  )
}
