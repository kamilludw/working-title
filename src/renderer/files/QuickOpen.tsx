import { RegistryContext, useAtom, useAtomRefresh, useAtomSet, useAtomValue } from '@effect/atom-react'
import { Cause } from 'effect'
import { AsyncResult, type Atom } from 'effect/reactivity'
import { useContext, useEffect, useMemo, useState } from 'react'
import type { Place } from '../../shared/domain.ts'
import { errorAtom } from '../call.ts'
import { useAppCommands } from '../commands.ts'
import { Icon } from '../Icon.tsx'
import { foundAtom } from '../language/state.ts'
import { useSymbols } from '../language/useSymbols.tsx'
import { openFile, type Shown, setOpener } from '../openFile.ts'
import { Palette } from '../Palette.tsx'
import { openedAtom, panelAtom, terminalTallAtom } from '../ui.ts'
import { makeFinder, parseLocation } from './find.ts'
import { relativeTo } from './links.ts'
import { replacingAtom } from './replacing.ts'
import {
  browsingAtom,
  choosingAtom,
  comparedAtom,
  expandedAtom,
  fileListAtom,
  folderAtom,
  goToAtom,
  inHalf,
  previewAtom,
  queryAtom,
  quickOpenAtom,
  searchWantedAtom,
  tabsAtom,
} from './state.ts'
import { foldersAbove, nameOf, parentOf, show, sideOf } from './tabs.ts'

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
  const [showing] = useState(() => (place: Place, path: string, line?: number, at?: number | Shown) => {
    const folder = registry.get(folderAtom(place))
    const relative = relativeTo(folder, path)
    if (relative === null) return registry.set(errorAtom, `${path} is outside this chat’s folder.`)
    const file = `${folder}/${relative}`
    registry.set(openedAtom, place.threadId ?? place.projectId)
    registry.update(tabsAtom(folder), (tabs) => show(tabs, relative))
    const shown = inHalf(sideOf(registry.get(tabsAtom(folder))), file)
    registry.update(expandedAtom(folder), (expanded) => [...new Set([...expanded, ...foldersAbove(relative)])])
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
  })
  useEffect(() => setOpener(showing), [showing])

  const searchFiles = (replacing: boolean) => {
    registry.set(replacingAtom, replacing)
    const selected = window.getSelection()?.toString() ?? ''
    if (selected.trim() !== '' && selected.length < 200 && !selected.includes('\n')) registry.set(queryAtom, selected)
    registry.set(foundAtom(registry.get(folderAtom(place))), null)
    registry.set(browsingAtom, true)
    registry.set(searchWantedAtom, true)
    setPanel('files')
  }
  useAppCommands([
    { id: 'open-file', run: () => setQuick('') },
    { id: 'search-files', run: () => searchFiles(false) },
    { id: 'replace-in-files', run: () => searchFiles(true) },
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
