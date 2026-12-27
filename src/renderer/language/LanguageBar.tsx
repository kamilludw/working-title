import { useAtom, useAtomValue } from '@effect/atom-react'
import { useContext } from 'react'
import type { Place } from '../../shared/domain.ts'
import { isPackage } from '../../shared/paths.ts'
import type { DocumentState } from '../../shared/rpc/language.ts'
import { withKeys } from '../commands.ts'
import { ActiveHalf, useHalfCommands } from '../files/half.ts'
import { bufferAtom, folderAtom, formatOnSaveAtom, quickOpenAtom } from '../files/state.ts'
import { views } from '../files/useBuffers.ts'
import { best } from '../fuzzy.ts'
import { Icon, IconButton } from '../Icon.tsx'
import { Palette } from '../Palette.tsx'
import { documentStateAtom } from './documents.ts'
import { problemsIn } from './extension.ts'
import { FROM_FORK, fixesAtom, noteAtom } from './state.ts'
import type { Actions } from './useActions.ts'

const Server = ({ name, state }: NonNullable<DocumentState['servers']>[number]) => {
  if (state._tag === 'Ready') return <span className="shrink-0 text-muted">{name}</span>
  if (state._tag === 'Starting') return <span className="shrink-0 text-muted">{name} is starting…</span>
  return (
    <span className="min-w-0 truncate text-bad" title={state.why}>
      {name} failed: {state.why}
    </span>
  )
}

const Fixes = () => {
  const [fixes, setFixes] = useAtom(fixesAtom)
  if (fixes === null) return null
  return (
    <Palette
      label="Quick fixes"
      placeholder="Quick fixes"
      choicesFor={(query) =>
        best(fixes, query, ({ title }) => title, 50).map(({ apply, title }, index) => ({
          id: `${index}`,
          title,
          icon: <Icon name="pencil" />,
          run: apply,
        }))
      }
      onClose={() => setFixes(null)}
    />
  )
}

/** Below the editor: what the language servers do, and what they say about the file. */
export const LanguageBar = (props: { readonly place: Place; readonly path: string; readonly actions: Actions }) => {
  const { actions, path, place } = props
  const isActive = useContext(ActiveHalf)
  const file = `${useAtomValue(folderAtom(place))}/${path}`
  const state = useAtomValue(documentStateAtom(file))
  const buffer = useAtomValue(bufferAtom(file))
  const [note, setNote] = useAtom(noteAtom)
  const [formats, setFormats] = useAtom(formatOnSaveAtom)
  const [, setQuickOpen] = useAtom(quickOpenAtom)
  const isFocused = () => views.get(file)?.dom.contains(document.activeElement) ?? false
  const inEditor = { when: isFocused }
  useHalfCommands([
    { id: 'definition', ...inEditor, showsEditor: true, run: actions.goToDefinitionHere },
    { id: 'references', ...inEditor, showsEditor: true, run: actions.findReferences },
    { id: 'rename-symbol', ...inEditor, showsEditor: true, run: actions.rename },
    { id: 'quick-fix', ...inEditor, showsEditor: true, run: actions.quickFixes },
    { id: 'format', ...inEditor, showsEditor: true, run: actions.format },
    { id: 'send-selection', ...inEditor, run: actions.sendSelection },
    { id: 'next-problem', showsEditor: true, run: actions.next },
    { id: 'previous-problem', showsEditor: true, run: actions.previous },
    // Elsewhere these keys add a project.
    { id: 'file-symbols', ...inEditor, run: () => setQuickOpen('@') },
    {
      id: 'format-on-save',
      title: formats ? 'No longer format on save' : 'Format on save',
      showsEditor: true,
      run: () => {
        setFormats(!formats)
        setNote(formats ? 'Files are saved as they are.' : 'Files are formatted when you save them.')
      },
    },
    { id: 'restart-language', showsEditor: true, run: () => void actions.restart() },
  ])

  const servers = state?.servers ?? []
  const isOff = state?.servers === null
  const readOnly = isPackage(file)
  if (servers.length === 0 && !isOff && !readOnly && note === null) return null
  const problems = buffer && servers.length > 0 ? problemsIn(buffer) : []
  const errors = problems.filter(({ severity }) => severity === 'error').length
  const cursor = buffer?.selection.main.head ?? 0
  const message = note ?? (isOff ? FROM_FORK : problems.find(({ from, to }) => from <= cursor && cursor <= to)?.message)
  // A message needs the room more than the names of servers that are fine.
  const named = servers.filter(({ state }) => message === undefined || state._tag !== 'Ready')
  return (
    <section
      aria-label="Language"
      className="flex h-7 shrink-0 items-center gap-2 overflow-hidden border-t border-line pr-1 pl-3 text-xs whitespace-nowrap"
    >
      {readOnly && <span className="shrink-0 text-muted">Read-only</span>}
      {named.map((server) => (
        <Server key={server.name} {...server} />
      ))}
      {servers.some(({ state }) => state._tag === 'Failed') && (
        <IconButton icon="retry" label="Restart language servers" onClick={() => void actions.restart()} />
      )}
      <span role="status" className="min-w-0 flex-1 truncate" title={message}>
        {message}
      </span>
      {problems.length > 0 && (
        <span className="flex shrink-0 items-center">
          <span className={errors > 0 ? 'text-bad' : 'text-warn'}>
            {problems.length} {problems.length === 1 ? 'problem' : 'problems'}
          </span>
          <IconButton
            icon="arrowUp"
            label="Previous problem"
            title={withKeys('Previous problem', 'previous-problem')}
            onClick={actions.previous}
          />
          <IconButton
            icon="arrowDown"
            label="Next problem"
            title={withKeys('Next problem', 'next-problem')}
            onClick={actions.next}
          />
          {place.threadId !== null && (
            <button
              type="button"
              aria-label="Send problems to chat"
              className="rounded px-1.5 py-0.5 text-muted hover:text-text"
              onClick={actions.sendProblems}
            >
              Send to chat
            </button>
          )}
        </span>
      )}
      {isActive && <Fixes />}
    </section>
  )
}
