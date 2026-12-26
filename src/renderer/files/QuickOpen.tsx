import { RegistryContext, useAtom, useAtomRefresh, useAtomSet, useAtomValue } from '@effect/atom-react'
import { Cause } from 'effect'
import { AsyncResult, type Atom } from 'effect/reactivity'
import { useContext, useEffect, useMemo, useState } from 'react'
import type { Place } from '../../shared/domain.ts'
import { WHOLE } from '../../shared/rpc/files.ts'
import { errorAtom } from '../call.ts'
import { useAppCommands } from '../commands.ts'
import { Icon } from '../Icon.tsx'
import { foundAtom } from '../language/state.ts'
import { useSymbols } from '../language/useSymbols.tsx'
import { openFile, type Shown, setOpener } from '../openFile.ts'
import { Palette } from '../Palette.tsx'
import { goAlong, visit } from '../trail.ts'
import { openedAtom, panelAtom, terminalTallAtom } from '../ui.ts'
import { makeFinder, parseLocation } from './find.ts'
import { relativeTo } from './links.ts'
import { replacingAtom } from './replacing.ts'
import {
  browsingAtom,
  bufferAtom,
  choosingAtom,
  comparedAtom,
  expandedAtom,
  fileListAtom,
  folderAtom,
  goToAtom,
  inHalf,
  jumpsAtom,
  previewAtom,
  queryAtom,
  quickOpenAtom,
  searchFolderAtom,
  searchWantedAtom,
  tabsAtom,
} from './state.ts'
import { foldersAbove, nameOf, parentOf, show, sideOf } from './tabs.ts'
import { views } from './useBuffers.ts'

const FileFinder = (props: {
  readonly place: Place
  readonly initial: string
  /** What to choose a file for, if not to open it. */
  readonly choosing: Atom.Type<typeof choosingAtom>
  readonly onClose: () => void
}) => {
  const { choosing, place } = props
  const result = useAtomValue(fileListAtom(place))
  const refresh = useAtomRefresh(fileListAtom(place))
  const { recent } = useAtomValue(tabsAtom(useAtomValue(folderAtom(place))))
  // Agents add files all the time.
  useEffect(() => {
    if (!result.waiting && !AsyncResult.isInitial(result)) refresh()
  }, [])
  const files = AsyncResult.isSuccess(result) ? result.value : null
  const choicesFor = useMemo(() => {
    const find = makeFinder(files ?? [], recent)
    let last: { readonly query: string; readonly choices: ReturnType<typeof toChoices> } | null = null
    const toChoices = (query: string) => {
      const { line, path } = parseLocation(query)
      return find(path).map((path) => ({
        id: path,
        title: nameOf(path),
        detail: parentOf(path),
        icon: <Icon name="files" />,
        run: () => (choosing ? choosing.choose(path) : openFile(place, path, line)),
      }))
    }
    // The palette asks on every render, also when only the mark moves.
    return (query: string) => {
      if (last?.query !== query) last = { query, choices: toChoices(query) }
      return last.choices
    }
  }, [files, recent, place, choosing])
  const [query, setQuery] = useState(props.initial)
  const symbols = useSymbols(place, choosing ? '' : query)
  const note = files
    ? null
    : AsyncResult.isFailure(result)
      ? (Cause.prettyErrors(result.cause)[0]?.message ?? 'The files could not be listed.')
      : 'Loading files…'
  return (
    <Palette
      label={choosing?.title ?? 'Open file'}
      placeholder={choosing?.title ?? 'File, name:line, @symbol here or #symbol anywhere'}
      initial={props.initial}
      choicesFor={symbols ? () => symbols.choices : choicesFor}
      note={symbols ? symbols.note : note}
      stale={symbols ? symbols.stale : files === null && !AsyncResult.isFailure(result)}
      onQuery={setQuery}
      onClose={props.onClose}
    />
  )
}

/** Opens files from anywhere in the window: quick open, search and `openFile`. Shows nothing until asked. */
export const QuickOpen = ({ place }: { readonly place: Place }) => {
  const registry = useContext(RegistryContext)
  const [quick, setQuick] = useAtom(quickOpenAtom)
  const [choosing, setChoosing] = useAtom(choosingAtom)
  const setPanel = useAtomSet(panelAtom)
  const [{ go, jump }] = useState(() => {
    const showAt = (place: Place, path: string, line?: number, at?: number | Shown) => {
      const folder = registry.get(folderAtom(place))
      const file = `${folder}/${path}`
      registry.set(openedAtom, place.threadId ?? place.projectId)
      registry.update(tabsAtom(folder), (tabs) => show(tabs, path))
      const shown = inHalf(sideOf(registry.get(tabsAtom(folder))), file)
      registry.update(expandedAtom(folder), (expanded) => [...new Set([...expanded, ...foldersAbove(path)])])
      registry.set(browsingAtom, false)
      // A line can only be shown in the text itself.
      if (line !== undefined) {
        registry.set(previewAtom(shown), false)
        registry.set(comparedAtom(shown), null)
      }
      const isColumn = typeof at === 'number'
      registry.set(goToAtom, { file, line, column: isColumn ? at : undefined, shown: isColumn ? undefined : at })
      registry.set(panelAtom, 'files')
      // It would hide the file.
      registry.set(terminalTallAtom, false)
    }
    /** Where the user is in the files of a folder. Null without an open one. */
    const spotIn = (folder: string) => {
      const tabs = registry.get(tabsAtom(folder))
      if (tabs.shown === null) return null
      const file = `${folder}/${tabs.shown}`
      const state = registry.get(previewAtom(inHalf(sideOf(tabs), file)))
        ? undefined
        : (views.get(file)?.state ?? registry.get(bufferAtom(file)))
      const line = state?.doc.lineAt(state.selection.main.head)
      const at = line && state ? state.selection.main.head - line.from : 0
      return { path: tabs.shown, line: line?.number, shown: line && { text: line.text, ranges: [[at, at]] as const } }
    }
    const jump: Parameters<typeof setOpener>[0] = (place, path, line, at) => {
      const folder = registry.get(folderAtom(place))
      const relative = relativeTo(folder, path)
      if (relative === null) return registry.set(errorAtom, `${path} is outside this chat’s folder.`)
      registry.update(jumpsAtom(folder), (jumps) => visit({ ...jumps, now: spotIn(folder) }, null))
      showAt(place, relative, line, at)
    }
    const go = (place: Place, direction: 'back' | 'forward') => {
      const folder = registry.get(folderAtom(place))
      const now = spotIn(folder)
      const next = goAlong(
        { ...registry.get(jumpsAtom(folder)), now },
        direction,
        (spot) => spot !== null && (spot.path !== now?.path || spot.line !== now.line),
      )
      if (!next?.now) return
      registry.set(jumpsAtom(folder), next)
      showAt(place, next.now.path, next.now.line, next.now.shown)
    }
    return { go, jump }
  })
  useEffect(() => setOpener(jump), [jump])

  const searchFiles = (replacing: boolean) => {
    registry.set(replacingAtom, replacing)
    const selected = window.getSelection()?.toString() ?? ''
    if (selected.trim() !== '' && selected.length < 200 && !selected.includes('\n')) registry.set(queryAtom, selected)
    const folder = registry.get(folderAtom(place))
    registry.set(foundAtom(folder), null)
    // Nothing is replaced in there.
    if (replacing) registry.update(searchFolderAtom(folder), (searched) => (searched.ignored ? WHOLE : searched))
    registry.set(browsingAtom, true)
    registry.set(searchWantedAtom, true)
    setPanel('files')
  }
  useAppCommands([
    { id: 'open-file', run: () => setQuick('') },
    { id: 'project-symbols', run: () => setQuick('#') },
    { id: 'search-files', run: () => searchFiles(false) },
    { id: 'replace-in-files', run: () => searchFiles(true) },
    { id: 'code-back', run: () => go(place, 'back') },
    { id: 'code-forward', run: () => go(place, 'forward') },
  ])
  if (quick === null && choosing === null) return null
  const close = () => {
    setQuick(null)
    setChoosing(null)
  }
  return (
    <FileFinder
      key={choosing?.title}
      place={place}
      initial={choosing ? '' : (quick ?? '')}
      choosing={choosing}
      onClose={close}
    />
  )
}
