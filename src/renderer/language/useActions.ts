import { indentUnit } from '@codemirror/language'
import type { EditorState } from '@codemirror/state'
import { EditorView, showDialog } from '@codemirror/view'
import { RegistryContext } from '@effect/atom-react'
import { Effect } from 'effect'
import { useContext, useMemo } from 'react'
import type { Place } from '../../shared/domain.ts'
import { applyChanges, changedLines, toChanges } from '../../shared/edits.ts'
import { inCodeBlock } from '../../shared/failure.ts'
import type { SearchMatch } from '../../shared/rpc/files.ts'
import type { Edits } from '../../shared/rpc/language.ts'
import { errorAtom, useCall } from '../call.ts'
import { countOf } from '../files/FileSearch.tsx'
import { browsingAtom, bufferAtom, folderAtom, formatOnSaveAtom, queryAtom, unsavedAtom } from '../files/state.ts'
import { type Buffers, views } from '../files/useBuffers.ts'
import { openFile } from '../openFile.ts'
import { addToDraft } from '../review.ts'
import { draftAtom, revealAtom } from '../ui.ts'
import { type Answer, openDocuments, positionIn, rangeIn } from './documents.ts'
import { problemsIn } from './extension.ts'
import { fixesAtom, foundAtom, noteAtom, startsAtom } from './state.ts'

/** The agent reads longer ones itself. */
const MAX_LINES = 60
/** The selected lines as text for an agent, or only where the cursor is. */
export const selectionAsText = (path: string, { doc, selection }: EditorState, isUnsaved: boolean) => {
  const { empty, from, to } = selection.main
  const first = doc.lineAt(from)
  if (empty) return `\`${path}:${first.number}\``
  const touched = doc.lineAt(to)
  // A selection of whole lines ends at the start of the next one.
  const last = to === touched.from ? doc.lineAt(to - 1) : touched
  const at = `\`${path}:${first.number}${first.number === last.number ? '' : `-${last.number}`}\``
  if (last.number - first.number >= MAX_LINES && !isUnsaved) return at
  return `${at}\n${inCodeBlock(doc.sliceString(first.from, last.to))}`
}

/** The problems of a file as text for an agent. */
export const problemsAsText = (path: string, state: EditorState) =>
  [
    'Problems:',
    ...problemsIn(state).map(({ from, message, severity, source }) => {
      const rule = source === '' ? '' : ` (${source})`
      return `- ${path}:${state.doc.lineAt(from).number} ${severity}: ${message.trim().replace(/\n/g, '\n  ')}${rule}`
    }),
  ].join('\n')

/** What language servers can do with the file at `path`, which is on screen. */
export const useActions = (place: Place, path: string, buffers: Buffers) => {
  const registry = useContext(RegistryContext)
  const call = useCall()
  return useMemo(() => {
    const folder = registry.get(folderAtom(place))
    const file = `${folder}/${path}`
    const say = (note: string | null) => registry.set(noteAtom, note)
    /** The answer, unless the text is another one now. Says what went wrong. */
    const current = <A>(answer: Answer<A>, view: EditorView): { readonly value: A } | null => {
      if (answer._tag === 'Failed') {
        say(answer.why)
        return null
      }
      if (answer.doc.eq(view.state.doc)) return answer
      say('The text changed meanwhile. Try again.')
      return null
    }
    const list = (title: string, matches: ReadonlyArray<SearchMatch>, complete: boolean) => {
      registry.set(foundAtom(folder), {
        title: `${title}: ${countOf(matches)}${complete ? '' : INCOMPLETE}`,
        matches,
        query: registry.get(queryAtom),
      })
      registry.set(browsingAtom, true)
    }

    /** What the servers are asked about, besides the files on disk. */
    const openTexts = () =>
      new Map([...openDocuments.keys()].map((file) => [file, registry.get(bufferAtom(file))?.doc]))
    /** Changes open files in their editors and the others on disk. `asked` has the texts that the edits are for. */
    const apply = async (
      { askedAt, files }: Edits,
      title: string,
      asked: ReturnType<typeof openTexts>,
      complete = true,
    ) => {
      const plans = files.map(({ edits, path }) => {
        const file = `${folder}/${path}`
        const doc = registry.get(bufferAtom(file))?.doc
        const isOpen = openDocuments.has(file)
        const changes = isOpen && doc ? toChanges(doc.toString(), edits) : []
        const isOther = isOpen ? asked.get(file) !== doc : registry.get(unsavedAtom(file))
        return {
          path,
          file,
          edits,
          doc,
          isOpen,
          changes: isOther ? null : changes,
          wasSaved: !registry.get(unsavedAtom(file)),
        }
      })
      const other = plans.find(({ changes }) => changes === null)
      if (other) return say(`${other.path} has changed, so nothing was done. Try again.`)
      const [here, onDisk] = [plans.filter(({ isOpen }) => isOpen), plans.filter(({ isOpen }) => !isOpen)]
      let written: ReadonlyArray<SearchMatch> = []
      if (onDisk.length > 0) {
        const edits = { askedAt, files: onDisk.map(({ edits, path }) => ({ edits, path })) }
        const done = await call((client) =>
          Effect.tap(client('ApplyEdits', { place, edits }), (lines) => Effect.sync(() => (written = lines))),
        )
        if (!done) return
      }
      const lines: Array<SearchMatch> = [...written]
      for (const { changes, doc, file, path, wasSaved } of here) {
        if (!changes || !doc) continue
        if (registry.get(bufferAtom(file))?.doc !== doc) {
          registry.set(errorAtom, `${path} changed meanwhile, so it was left as it is.`)
          continue
        }
        buffers.edit(path, [...changes])
        lines.push(...changedLines(path, applyChanges(doc.toString(), changes), changes))
        // The others are on disk too.
        if (wasSaved) void buffers.save(path)
      }
      if (files.length > 1) list(title, lines, complete)
      say(files.length > 1 ? null : `${title}${complete ? '' : INCOMPLETE}`)
    }

    const goToDefinition = async (view: EditorView, at: number) => {
      const answer = current(
        await (openDocuments
          .get(file)
          ?.ask((client, open) => client('FindDefinition', { ...open, position: positionIn(view.state.doc, at) })) ??
          NOT_KNOWN),
        view,
      )
      const [first] = answer?.value ?? []
      if (first) openFile(place, first.path, first.position.line + 1, first.position.character + 1)
      else if (answer) say('No definition found.')
    }
    const withView =
      (work: (view: EditorView, known: NonNullable<ReturnType<typeof openDocuments.get>>) => unknown) => () => {
        const view = views.get(file)
        const known = openDocuments.get(file)
        if (!view) return
        if (!known?.state()?.servers.length) return say('No language server for this file.')
        say(null)
        void work(view, known)
      }
    const step = (direction: 1 | -1) => () => {
      const view = views.get(file)
      if (!view) return
      const all = problemsIn(view.state)
      const { from, to } = view.state.selection.main
      const next =
        direction === 1
          ? (all.find((one) => one.from > from || (one.from === from && one.to > to)) ?? all[0])
          : (all.findLast((one) => one.from < from) ?? all.at(-1))
      if (!next) return
      view.dispatch({
        selection: { anchor: next.from, head: next.to },
        effects: EditorView.scrollIntoView(next.from, { y: 'center' }),
      })
      view.focus()
    }

    /** What would change, or why that isn't known. */
    const formatting = async (
      view: EditorView,
      known: NonNullable<ReturnType<typeof openDocuments.get>>,
    ): Promise<Answer<ReturnType<typeof toChanges>>> => {
      const options = { insertSpaces: view.state.facet(indentUnit) !== '\t', tabSize: view.state.tabSize }
      const answer = await known.ask((client, open) => client('FormatDocument', { ...open, ...options }))
      return answer._tag === 'Failed' ? answer : { ...answer, value: toChanges(answer.doc.toString(), answer.value) }
    }

    const toChat = (text: string) => {
      if (place.threadId === null) return say('Open a chat first.')
      const draft = draftAtom(place.threadId)
      registry.set(draft, addToDraft(registry.get(draft), text))
      registry.set(revealAtom, undefined)
      requestAnimationFrame(() => document.querySelector<HTMLElement>('textarea[aria-label="Message"]')?.focus())
    }

    return {
      goToDefinition: (at: number) => {
        const view = views.get(file)
        if (view) void goToDefinition(view, at)
      },
      goToDefinitionHere: withView((view) => goToDefinition(view, view.state.selection.main.head)),
      findReferences: withView(async (view, known) => {
        const { main } = view.state.selection
        const position = positionIn(view.state.doc, main.head)
        const word = view.state.wordAt(main.head)
        say('Looking…')
        const answer = current(await known.ask((client, open) => client('FindReferences', { ...open, position })), view)
        if (!answer) return
        const { complete, matches } = answer.value
        if (matches.length === 0) return say('No references found.')
        say(null)
        list(word ? view.state.sliceDoc(word.from, word.to) : 'References', matches, complete)
      }),
      rename: withView(async (view, known) => {
        const word = view.state.wordAt(view.state.selection.main.head)
        if (!word) return say('Put the cursor on a name first.')
        const old = view.state.sliceDoc(word.from, word.to)
        const { doc } = view.state
        const { result } = showDialog(view, {
          label: 'Rename',
          input: { type: 'text', name: 'name', value: old, 'aria-label': 'New name', spellcheck: 'false' },
          submitLabel: 'Rename',
          focus: true,
          top: true,
        })
        view.dom.querySelector<HTMLInputElement>('.cm-dialog input[name=name]')?.select()
        const form = await result
        const name = form && String(new FormData(form).get('name')).trim()
        view.focus()
        if (!name || name === old) return
        if (view.state.doc !== doc) return say('The text changed meanwhile. Try again.')
        const position = positionIn(doc, word.from)
        const asked = openTexts()
        say('Looking…')
        const answer = current(
          await known.ask((client, open) => client('RenameSymbol', { ...open, position, name })),
          view,
        )
        if (answer) await apply(answer.value.edits, `Renamed to ${name}`, asked, answer.value.complete)
      }),
      format: withView(async (view, known) => {
        if (view.state.readOnly) return say('This file is read-only.')
        const answer = current(await formatting(view, known), view)
        if (!answer) return
        if (!answer.value?.length) return say('Nothing to format.')
        buffers.edit(path, [...answer.value])
      }),
      /** Saves, formatted first when the user wants that and it doesn't take long. */
      save: async () => {
        const view = views.get(file)
        const known = openDocuments.get(file)
        const isReady = known?.state()?.servers.some(({ state }) => state._tag === 'Ready')
        if (registry.get(formatOnSaveAtom) && view && known && isReady && registry.get(unsavedAtom(file))) {
          const answer = await Promise.race([
            formatting(view, known),
            new Promise<null>((late) => setTimeout(late, 1_500, null)),
          ])
          if (answer?._tag === 'Answer' && answer.value?.length && answer.doc.eq(view.state.doc))
            buffers.edit(path, [...answer.value])
        }
        await buffers.save(path)
      },
      quickFixes: withView(async (view, known) => {
        const { main } = view.state.selection
        const { from, to } = view.state.doc.lineAt(main.head)
        const all = problemsIn(view.state)
        const near =
          all.find((one) => one.from <= main.to && one.to >= main.from) ??
          all.find((one) => one.from <= to && one.to >= from) ??
          main
        const range = rangeIn(view.state.doc, near)
        const asked = openTexts()
        const answer = current(await known.ask((client, open) => client('QuickFixes', { ...open, range })), view)
        if (answer?.value.length === 0) say('No quick fix here.')
        else if (answer)
          registry.set(
            fixesAtom,
            answer.value.map(({ edits, title }) => ({ title, apply: () => void apply(edits, title, asked) })),
          )
      }),
      next: step(1),
      previous: step(-1),
      sendProblems: () => {
        const buffer = registry.get(bufferAtom(file))
        if (buffer) toChat(problemsAsText(path, buffer))
      },
      sendSelection: () => {
        const view = views.get(file)
        if (view) toChat(selectionAsText(path, view.state, registry.get(unsavedAtom(file))))
      },
      restart: async () => {
        if (await call((client) => client('StopLanguageServers', { place })))
          registry.update(startsAtom(folder), (starts) => starts + 1)
      },
    }
  }, [registry, call, place, path, buffers])
}
export type Actions = ReturnType<typeof useActions>

const INCOMPLETE = ', may be incomplete'
const NOT_KNOWN: Answer<never> = { _tag: 'Failed', why: 'No language server for this file.' }
