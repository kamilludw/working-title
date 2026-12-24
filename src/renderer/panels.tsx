import { useAtom, useAtomValue } from '@effect/atom-react'
import type { FunctionComponent } from 'react'
import type { Place } from '../shared/domain.ts'
import { ChangesPanel } from './ChangesPanel.tsx'
import { useAppCommands } from './commands.ts'
import { FilesPanel } from './FilesPanel.tsx'
import { IconButton, type IconName } from './Icon.tsx'
import { PreviewPanel } from './PreviewPanel.tsx'
import { PullRequestPanel } from './PullRequestPanel.tsx'
import { useToggleTerminal } from './terminal/state.ts'
import { type PanelId, panelAtom, terminalAtom, wideAtom } from './ui.ts'

interface Panel {
  readonly name: string
  readonly icon: IconName
  readonly keys: string
  readonly View: FunctionComponent<{ readonly place: Place }>
}
const PANELS: Readonly<Record<PanelId, Panel>> = {
  changes: { name: 'Changes', icon: 'diff', keys: '⌘⇧G', View: ChangesPanel },
  files: { name: 'Files', icon: 'files', keys: '⌘⇧E', View: FilesPanel },
  pullRequest: { name: 'Pull request', icon: 'pullRequest', keys: '⌘⇧R', View: PullRequestPanel },
  preview: { name: 'Preview', icon: 'globe', keys: '⌘⇧B', View: PreviewPanel },
}
const ALL = Object.entries(PANELS) as ReadonlyArray<[PanelId, Panel]>

/** Opens and closes what is next to a thread. Belongs in the header of whatever fills the window. */
export const PanelButtons = () => {
  const [panel, setPanel] = useAtom(panelAtom)
  const terminal = useAtomValue(terminalAtom)
  const toggleTerminal = useToggleTerminal()
  const toggle = (id: PanelId) => setPanel(panel === id ? null : id)
  useAppCommands([
    ...ALL.map(([id, { keys, name }]) => ({ id: `panel-${id}`, title: `Show ${name}`, keys, run: () => toggle(id) })),
    { id: 'terminal', title: 'Show Terminal', keys: '⌘J', run: () => toggleTerminal(!terminal) },
  ])
  return (
    <div role="toolbar" aria-label="Panels" className="ml-auto flex shrink-0">
      {ALL.map(([id, { icon, keys, name }]) => (
        <IconButton
          key={id}
          icon={icon}
          label={name}
          title={`${name} ${keys}`}
          aria-pressed={panel === id}
          onClick={() => toggle(id)}
        />
      ))}
      <IconButton
        icon="terminal"
        label="Terminal"
        title="Terminal ⌘J"
        aria-pressed={terminal}
        onClick={() => toggleTerminal(!terminal)}
      />
    </div>
  )
}

export const Panel = ({ place }: { readonly place: Place }) => {
  const [panel, setPanel] = useAtom(panelAtom)
  const [wide, setWide] = useAtom(wideAtom)
  if (panel === null) return null
  const { name, View } = PANELS[panel]
  return (
    <aside
      aria-label={name}
      // On a narrow window there is no room for both.
      className={`flex min-w-0 flex-col border-l border-line max-[1100px]:flex-1 ${wide ? 'flex-1' : 'w-[52%]'}`}
    >
      <header className="drag flex h-11 shrink-0 items-center border-b border-line pr-3 pl-5">
        <h2 className="flex-1 font-semibold">{name}</h2>
        <IconButton
          icon={wide ? 'shrink' : 'expand'}
          label={wide ? 'Show the chat too' : 'Fill the window'}
          // There it fills the window anyway.
          className="max-[1100px]:hidden"
          onClick={() => setWide(!wide)}
        />
        <IconButton icon="close" label={`Close ${name}`} onClick={() => setPanel(null)} />
      </header>
      <View place={place} />
    </aside>
  )
}
