import { useAtomValue } from '@effect/atom-react'
import { useEffect, useState } from 'react'
import type { Place } from '../../shared/domain.ts'
import type { CodeSymbol } from '../../shared/rpc/language.ts'
import { folderAtom, tabsAtom } from '../files/state.ts'
import { best } from '../fuzzy.ts'
import { Icon } from '../Icon.tsx'
import { openFile } from '../openFile.ts'
import type { Choice } from '../Palette.tsx'
import { openDocuments } from './documents.ts'

/** What `@name` finds in the open file, and `#name` in the whole project. Null for any other query. */
export const useSymbols = (place: Place, query: string) => {
  const folder = useAtomValue(folderAtom(place))
  const { shown } = useAtomValue(tabsAtom(folder))
  const scope = query.startsWith('@') ? 'file' : query.startsWith('#') ? 'project' : null
  const [answered, setFound] = useState<{
    readonly scope: typeof scope
    readonly symbols: ReadonlyArray<CodeSymbol>
    readonly note: string | null
  }>()
  const name = query.slice(1).trim()
  /** In a file, all are asked for at once. */
  const asked = scope === 'project' ? name : ''
  useEffect(() => {
    if (scope === null) return
    const known = openDocuments.get(`${folder}/${shown}`)
    if (!known?.state()?.servers.length)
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
  }, [scope, asked, folder, shown])

  if (scope === null) return null
  const found = answered?.scope === scope ? answered : null
  const symbols = scope === 'file' ? best(found?.symbols ?? [], name, ({ name }) => name, 200) : (found?.symbols ?? [])
  return {
    note: found ? found.note : 'Looking for symbols…',
    choices: symbols.map(
      ({ container, kind, location: { path, position }, name }, index): Choice => ({
        id: `${index}`,
        title: name,
        detail: [kind, container].filter(Boolean).join(' · '),
        icon: <Icon name="symbol" />,
        ...(scope === 'project' && { aside: path }),
        run: () => openFile(place, path, position.line + 1, position.character + 1),
      }),
    ),
  }
}
