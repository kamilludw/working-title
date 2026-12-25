import { RegistryContext, useAtomValue } from '@effect/atom-react'
import { useContext, useEffect, useState } from 'react'
import type { Place } from '../../shared/domain.ts'
import type { CodeSymbol } from '../../shared/rpc/language.ts'
import { headingsIn, isMarkdown } from '../files/headings.ts'
import { bufferAtom, comparedAtom, folderAtom, goToAtom, inHalf, previewAtom, tabsAtom } from '../files/state.ts'
import { sideOf } from '../files/tabs.ts'
import { best } from '../fuzzy.ts'
import { Icon } from '../Icon.tsx'
import { openFile } from '../openFile.ts'
import type { Choice } from '../Palette.tsx'
import { openDocuments } from './documents.ts'
import { FROM_FORK } from './state.ts'

/** By the level of a heading. */
const INDENTS = ['', '', 'ml-4', 'ml-8', 'ml-12', 'ml-16', 'ml-20']

/** What `@name` finds in the open file, and `#name` in the whole project. Null for any other query. */
export const useSymbols = (place: Place, query: string) => {
  const folder = useAtomValue(folderAtom(place))
  const registry = useContext(RegistryContext)
  const tabs = useAtomValue(tabsAtom(folder))
  const { shown } = tabs
  const scope = query.startsWith('@') ? 'file' : query.startsWith('#') ? 'project' : null
  const [answered, setFound] = useState<{
    readonly scope: typeof scope
    readonly symbols: ReadonlyArray<CodeSymbol & { readonly level?: number }>
    readonly note: string | null
  }>()
  const name = query.slice(1).trim()
  /** In a file, all are asked for at once. */
  const asked = scope === 'project' ? name : ''
  useEffect(() => {
    if (scope === null) return
    if (scope === 'file' && shown !== null && isMarkdown(shown)) {
      let wanted = true
      void headingsIn(registry.get(bufferAtom(`${folder}/${shown}`))?.doc.toString() ?? '').then((headings) => {
        const symbols = headings.map(({ level, line, text }) => ({
          name: text,
          kind: '',
          container: '',
          level,
          location: { path: shown, position: { line: line - 1, character: 0 } },
        }))
        if (wanted) setFound({ scope, symbols, note: symbols.length === 0 ? 'No headings.' : null })
      })
      return () => {
        wanted = false
      }
    }
    const known = openDocuments.get(`${folder}/${shown}`)
    if (known?.state()?.servers === null) return setFound({ scope, symbols: [], note: FROM_FORK })
    if (!known?.state()?.servers?.length)
      return setFound({ scope, symbols: [], note: 'Open a file with a language server first.' })
    if (scope === 'project' && asked === '') return setFound({ scope, symbols: [], note: 'Type a name.' })
    let wanted = true
    const timer = setTimeout(async () => {
      const answer = await known.ask((client, open) =>
        scope === 'file' ? client('ListSymbols', open) : client('FindSymbols', { ...open, query: asked }),
      )
      if (!wanted) return
      if (answer._tag === 'Failed') setFound({ scope, symbols: [], note: answer.why })
      else setFound({ scope, symbols: answer.value, note: null })
    }, 100)
    return () => {
      wanted = false
      clearTimeout(timer)
    }
  }, [scope, asked, folder, shown, registry])

  if (scope === null) return null
  const found = answered?.scope === scope ? answered : null
  const symbols = scope === 'file' ? best(found?.symbols ?? [], name, ({ name }) => name, 200) : (found?.symbols ?? [])
  return {
    note: found ? found.note : 'Looking for symbols…',
    choices: symbols.map(
      ({ container, kind, level = 1, location: { path, position }, name }, index): Choice => ({
        id: `${index}`,
        title: name,
        detail: [kind, container].filter(Boolean).join(' · '),
        icon: <Icon name={kind === '' ? 'outline' : 'symbol'} className={INDENTS[level] ?? ''} />,
        ...(scope === 'project' && { aside: path }),
        run: () => {
          const file = `${folder}/${path}`
          const shown = inHalf(sideOf(tabs), file)
          // A heading is found in the drawn text too.
          if (kind === '' && registry.get(previewAtom(shown))) {
            registry.set(comparedAtom(shown), null)
            registry.set(goToAtom, { file, line: position.line + 1, column: undefined })
          } else openFile(place, path, position.line + 1, position.character + 1)
        },
      }),
    ),
  }
}
