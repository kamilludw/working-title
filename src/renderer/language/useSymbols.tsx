import { RegistryContext, useAtomSet, useAtomValue } from '@effect/atom-react'
import { Exit } from 'effect'
import { Atom } from 'effect/reactivity'
import { useContext, useEffect, useState } from 'react'
import type { Place } from '../../shared/domain.ts'
import type { CodeSymbol, FoundSymbols } from '../../shared/rpc/language.ts'
import { Backend, type Call } from '../backend.ts'
import { messageOf } from '../call.ts'
import { headingsIn, isMarkdown } from '../files/headings.ts'
import {
  bufferAtom,
  comparedAtom,
  folderAtom,
  goToAtom,
  inHalf,
  isOpenAtom,
  previewAtom,
  tabsAtom,
} from '../files/state.ts'
import { sideOf } from '../files/tabs.ts'
import { best } from '../fuzzy.ts'
import { Icon } from '../Icon.tsx'
import { openFile } from '../openFile.ts'
import type { Choice } from '../Palette.tsx'
import { type LanguageDocument, openDocuments } from './documents.ts'
import { FROM_FORK } from './state.ts'

/** A newer search ends the one before it: the server takes them in turn, and other questions wait for that too. */
const searchAtom = Backend.runtime.fn((request: Call) => Backend.use(request))

/** By the level of a heading. */
const INDENTS = ['', '', 'ml-4', 'ml-8', 'ml-12', 'ml-16', 'ml-20']

/** What `@name` finds in the open file, and `#name` in the whole project. Null for any other query. */
export const useSymbols = (place: Place, query: string) => {
  const folder = useAtomValue(folderAtom(place))
  const registry = useContext(RegistryContext)
  const tabs = useAtomValue(tabsAtom(folder))
  const { shown } = tabs
  /** Asks again once the text of the file is there. */
  const isOpen = useAtomValue(isOpenAtom(`${folder}/${shown}`))
  const search = useAtomSet(searchAtom, { mode: 'promiseExit' })
  const scope = query.startsWith('@') ? 'file' : query.startsWith('#') ? 'project' : null
  const [answered, setFound] = useState<{
    readonly scope: typeof scope
    /** What it is the answer to. */
    readonly asked: string
    readonly symbols: ReadonlyArray<CodeSymbol & { readonly level?: number }>
    readonly note: string | null
  }>()
  /** Counts up once the servers of the open file are known. */
  const [settled, setSettled] = useState(0)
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
        if (wanted) setFound({ scope, asked, symbols, note: symbols.length === 0 ? 'No headings.' : null })
      })
      return () => {
        wanted = false
      }
    }
    const say = (note: string | null, symbols: ReadonlyArray<CodeSymbol> = []) =>
      setFound({ scope, asked, symbols, note })
    const known = openDocuments.get(`${folder}/${shown}`)
    if (known?.isPending()) {
      let wanted = true
      void known.settled().then(() => wanted && setSettled((count) => count + 1))
      return () => {
        wanted = false
      }
    }
    if (known?.state()?.servers === null) return say(FROM_FORK)
    const isServed = Boolean(known?.state()?.servers?.length)
    if (scope === 'file' && !isServed) return say('Open a file with a language server first.')
    if (scope === 'project' && asked === '') return say('Type a name.')
    // Half the project has any one letter.
    if (!isServed && asked.length < 2) return say('Type at least two letters.')
    let wanted = true
    const sayFound = (found: FoundSymbols) => {
      if (found === null) return say(FROM_FORK)
      const { complete, server, symbols } = found
      if (symbols.length === 0 && server !== null) return say(`${server} found nothing.`)
      say(complete ? null : 'There may be more.', symbols)
    }
    const askOpenFile = async <A,>(
      document: LanguageDocument,
      request: Parameters<typeof document.ask<A>>[0],
      sayAnswer: (answer: A) => void,
    ) => {
      const answer = await document.ask(request, search)
      if (!wanted) return
      if (answer._tag === 'Failed') say(answer.why)
      else sayAnswer(answer.value)
    }
    const askProject = async () => {
      const exit = await search((client) => client('SearchSymbols', { place, query: asked }))
      if (!wanted) return
      if (Exit.isFailure(exit)) say(messageOf(exit.cause))
      else sayFound(exit.value as FoundSymbols)
    }
    const ask = () => {
      if (!known || !isServed) return askProject()
      return scope === 'file'
        ? askOpenFile(
            known,
            (client, open) => client('ListSymbols', open),
            (symbols) => say(null, symbols),
          )
        : askOpenFile(known, (client, open) => client('FindSymbols', { ...open, query: asked }), sayFound)
    }
    const timer = setTimeout(() => void ask(), 100)
    return () => {
      wanted = false
      clearTimeout(timer)
      registry.set(searchAtom, Atom.Interrupt)
    }
  }, [scope, asked, place, folder, shown, isOpen, registry, search, settled])

  if (scope === null) return null
  const found = answered?.scope === scope ? answered : null
  const symbols = scope === 'file' ? best(found?.symbols ?? [], name, ({ name }) => name, 200) : (found?.symbols ?? [])
  const isStale = found?.asked !== asked
  return {
    // What was found before stays until there is an answer, or the list would flash with every letter.
    note: isStale && symbols.length === 0 ? 'Looking for symbols…' : (found?.note ?? null),
    stale: isStale,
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
