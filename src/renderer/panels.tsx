import { useAtom, useAtomSet, useAtomValue } from '@effect/atom-react'
import { AsyncResult, Atom } from 'effect/reactivity'
import type { FunctionComponent } from 'react'
import { isActive, type Place } from '../shared/domain.ts'
import { walkRows } from './arrows.ts'
import { Boundary, NotShown } from './Boundary.tsx'
import { ChangesPanel } from './ChangesPanel.tsx'
import { slowActionAtom } from './changes.ts'
import { useAppCommands, withKeys } from './commands.ts'
import { FilesPanel } from './FilesPanel.tsx'
import { IconButton, type IconName } from './Icon.tsx'
import { PullRequestPanel } from './PullRequestPanel.tsx'
import { openedBriefAtom } from './pullRequestAtoms.ts'
import { aboutPullRequest, allGoodFor, lookOf } from './pullRequests.ts'
import { useToggleTerminal } from './terminal/state.ts'
import {
  openedThreadAtom,
  type PanelId,
  panelAtom,
  placeAtom,
  showPanelAtom,
  terminalAtom,
  terminalTallAtom,
  wideAtom,
} from './ui.ts'
import { useFresh } from './useFresh.ts'

interface Panel {
  readonly name: string
  readonly icon: IconName
  readonly View: FunctionComponent<{ readonly place: Place }>
}
const PANELS: Readonly<Record<PanelId, Panel>> = {
  changes: { name: 'Changes', icon: 'diff', View: ChangesPanel },
  files: { name: 'Files', icon: 'files', View: FilesPanel },
  pullRequest: { name: 'Pull request', icon: 'pullRequest', View: PullRequestPanel },
}
const ALL = Object.entries(PANELS) as ReadonlyArray<[PanelId, Panel]>

/** Changes with what the open chat does that GitHub may know of: a turn, a push. Null while that isn't known. */
const momentAtom = Atom.make((get) => {
  const place = get(placeAtom)
  const thread = get(openedThreadAtom)
  return place && JSON.stringify([thread && isActive(thread.state), get(slowActionAtom(place)).waiting])
})

/** How the pull request of the open chat's branch is. Null without an answer of now: an old one would mislead. */
const useBrief = () => {
  const result = useAtomValue(useAtomValue(openedBriefAtom))
  return AsyncResult.isSuccess(result) ? (result.value.found[0] ?? null) : null
}

const usePanels = () => {
  const [panel, setPanel] = useAtom(panelAtom)
  const showPanel = useAtomSet(showPanelAtom)
  const terminal = useAtomValue(terminalAtom)
  const tall = useAtomValue(terminalTallAtom)
  const toggleTerminal = useToggleTerminal()
  return {
    panel,
    // Behind a terminal that fills the window nobody sees that it is open.
    toggle: (id: PanelId) => (panel === id && !(terminal && tall) ? setPanel(null) : showPanel(id)),
    terminal,
    toggleTerminal: () => toggleTerminal(!terminal),
  }
}

const PanelIcons = ({ className }: { readonly className: string }) => {
  const { panel, terminal, toggle, toggleTerminal } = usePanels()
  const brief = useBrief()
  const look = brief && lookOf(brief)
  const about = brief && [`Pull request #${brief.number}`, aboutPullRequest(brief)].filter(Boolean).join(', ')
  return (
    <div role="toolbar" aria-label="Panels" className={`flex shrink-0 ${className}`}>
      {ALL.map(([id, { icon, name }]) => {
        const [own, label] = id === 'pullRequest' ? [look, about ?? name] : [null, name]
        return (
          <IconButton
            key={id}
            icon={own?.icon ?? icon}
            iconClass={own?.className}
            label={label}
            title={withKeys(label, `panel-${id}`)}
            aria-pressed={panel === id}
            onClick={() => toggle(id)}
          />
        )
      })}
      <IconButton
        icon="terminal"
        label="Terminal"
        title={withKeys('Terminal', 'terminal')}
        aria-pressed={terminal}
        onClick={toggleTerminal}
      />
    </div>
  )
}

/** Opens and closes what is next to a thread. Belongs in the header of whatever fills the window. */
export const PanelButtons = () => {
  const { toggle, toggleTerminal } = usePanels()
  // Here, as the icons are there twice while a panel is open.
  useFresh(useAtomValue(openedBriefAtom), allGoodFor, useAtomValue(momentAtom))
  useAppCommands([
    ...ALL.map(([id]) => ({ id: `panel-${id}` as const, run: () => toggle(id) })),
    { id: 'terminal', run: toggleTerminal },
  ])
  return <PanelIcons className="ml-auto" />
}

export const Panel = ({ place }: { readonly place: Place }) => {
  const [panel, setPanel] = useAtom(panelAtom)
  const [wide, setWide] = useAtom(wideAtom)
  if (panel === null) return null
  const { name, View } = PANELS[panel]
  return (
    <aside
      data-area
      aria-label={name}
      onKeyDown={walkRows}
      // On a narrow window there is no room for both.
      className={`flex min-w-0 flex-col border-l border-line max-[1100px]:flex-1 ${wide ? 'flex-1' : 'w-[52%]'}`}
    >
      <header className="drag flex h-11 shrink-0 items-center border-b border-line pr-3 pl-5">
        <h2 className="flex-1 font-semibold">{name}</h2>
        {/* Those of the chat are hidden with it. */}
        <PanelIcons className={wide ? '' : 'min-[1100px]:hidden'} />
        <IconButton
          icon={wide ? 'shrink' : 'expand'}
          label={wide ? 'Show the chat too' : 'Fill the window'}
          // There it fills the window anyway.
          className="max-[1100px]:hidden"
          onClick={() => setWide(!wide)}
        />
        <IconButton icon="close" label={`Close ${name}`} onClick={() => setPanel(null)} />
      </header>
      {/* What doesn't fit scrolls, or it would run under the terminal. */}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-y-auto">
        <Boundary of={`${panel} ${place.projectId} ${place.threadId}`} instead={(why) => <NotShown why={why} />}>
          <View place={place} />
        </Boundary>
      </div>
    </aside>
  )
}
