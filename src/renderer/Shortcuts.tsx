import { appCommands, shortcutGroups } from './commands.ts'
import { editorShortcuts } from './editor.ts'
import { IconButton } from './Icon.tsx'
import { useModal } from './useModal.ts'

/** Every shortcut there is, read from the commands themselves. */
export const Shortcuts = (props: { readonly onClose: () => void }) => {
  const { close, dialog } = useModal(props.onClose)
  // The app's own come first, unless they are only for some parts of it.
  const taken = new Set(appCommands().flatMap(({ keys, when }) => (when ? [] : [keys])))
  const groups = [
    ...shortcutGroups(),
    { name: 'Editor', shortcuts: editorShortcuts.filter(({ keys }) => !taken.has(keys)) },
  ]
  return (
    <dialog
      {...dialog}
      aria-label="Keyboard shortcuts"
      className="m-auto max-h-[85vh] w-[min(56rem,92vw)] overflow-y-auto rounded-xl border border-line bg-panel p-0 text-text shadow-2xl backdrop:bg-black/20"
      // A click beside it.
      onPointerDown={(event) => event.target === event.currentTarget && close()}
    >
      <header className="sticky top-0 flex items-center border-b border-line bg-panel py-2 pr-3 pl-5">
        <h2 className="flex-1 font-semibold">Keyboard shortcuts</h2>
        <IconButton icon="close" label="Close" onClick={close} />
      </header>
      <div className="columns-[16rem] gap-8 px-5 py-4 text-xs">
        {groups.map(({ name, shortcuts }) => (
          <section key={name} aria-label={name} className="mb-4">
            <h3 className="mb-1 font-semibold">{name}</h3>
            <ul>
              {shortcuts.map(({ id, keys, title }) => (
                <li key={id} className="flex break-inside-avoid items-baseline gap-3 py-0.5">
                  <span className="min-w-0 flex-1">{title}</span>
                  <kbd className="shrink-0 font-sans text-muted">{keys}</kbd>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </dialog>
  )
}
