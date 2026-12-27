import { indentUnit } from '@codemirror/language'
import { diff } from '@codemirror/merge'
import type { EditorState } from '@codemirror/state'
import { EditorView, showDialog } from '@codemirror/view'
import { RegistryContext } from '@effect/atom-react'
import { useContext, useMemo } from 'react'
import type { Place } from '../../shared/domain.ts'
import { type Change, toChanges } from '../../shared/edits.ts'
import { inCodeBlock } from '../../shared/failure.ts'
import { byLine } from '../../shared/lineDiff.ts'
import { askToOpen } from '../areas.ts'
import { useCall } from '../call.ts'
import { bufferAtom, folderAtom, formatOnSaveAtom, unsavedAtom } from '../files/state.ts'
import { nameOf, parentOf } from '../files/tabs.ts'
import { type Buffers, views } from '../files/useBuffers.ts'
import { openFile } from '../openFile.ts'
import { addToDraft } from '../review.ts'
import { draftAtom, openedAtom, revealChatAtom } from '../ui.ts'
import { type Answer, openDocuments, positionIn, rangeIn } from './documents.ts'
import { problemsIn } from './extension.ts'
import { firstWordOf, nameAt } from './name.ts'
import type { OutsideFile } from './Outside.tsx'
import { FROM_FORK, fixesAtom, startsAtom } from './state.ts'
import { useApply } from './useApply.ts'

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

/** A formatter can change every indent, and `}` is then like that of another depth. */
const withoutIndent = (line: string) => line.replace(/^[ \t]+/, '')
const EFFORT = byLine({ scanLimit: 500, timeout: 100 }, withoutIndent)
/** Only what is different in a change, so that the cursor stays where it is when all of the text comes anew. */
export const finer = (text: string, { from, insert, to }: Change): ReadonlyArray<Change> =>
  diff(text.slice(from, to), insert, EFFORT).map(({ fromA, fromB, toA, toB }) => ({
    from: from + fromA,
    to: from + toA,
    insert: insert.slice(fromB, toB),
  }))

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
export const useActions = (
  place: Place,
  path: string,
  buffers: Buffers,
  /** Shows a definition that isn't in the place's folder. */
  showOutside: (file: OutsideFile) => void,
) => {
  const registry = useContext(RegistryContext)
  const call = useCall()
  const applying = useApply(place, buffers)
  return useMemo(() => {
    const { apply, list, openTexts, say } = applying
    let hasFailed = false
    const folder = registry.get(folderAtom(place))
    const file = `${folder}/${path}`
    /** The answer, unless the text is another one now. Says what went wrong. */
    const current = <A>(answer: Answer<A>): Extract<Answer<A>, { _tag: 'Answer' }> | null => {
      if (answer._tag === 'Failed') {
        say(answer.why)
        return null
      }
      if (registry.get(bufferAtom(file))?.doc.eq(answer.doc)) return answer
      say('The text changed meanwhile. Try again.')
      return null
    }
    const goToDefinition = async (view: EditorView, at: number, mayOpen: () => boolean) => {
      say('Looking…')
      const answer = current(
        await (openDocuments
          .get(file)
          ?.ask((client, open) => client('FindDefinition', { ...open, position: positionIn(view.state.doc, at) })) ??
          NOT_KNOWN),
      )
      if (!answer) return
      const found = answer.value
      if (!found) return say('No definition found.')
      if (!mayOpen()) {
        const folder = parentOf(found.path)
        // The bar cuts off the end.
        return say(`Found in ${nameOf(found.path)}:${found.position.line + 1}${folder && `, ${folder}`}`)
      }
      say(null)
      if (found._tag === 'Outside') showOutside(found)
      else openFile(place, found.path, found.position.line + 1, found.position.character + 1)
    }
    const withView =
      (
        work: (
          view: EditorView,
          known: NonNullable<ReturnType<typeof openDocuments.get>>,
          /** Whether the user still waits for it. */
          mayOpen: () => boolean,
        ) => unknown,
        needsServer = true,
      ) =>
      async () => {
        const mayOpen = askToOpen(() => registry.get(openedAtom))
        const view = views.get(file)
        const known = openDocuments.get(file)
        if (!view) return
        const servers = (known?.state() ?? (await known?.settled()))?.servers
        // Another file by now.
        if (views.get(file) !== view) return
        if (servers === null) return say(FROM_FORK)
        if (!known || !servers || (needsServer && servers.length === 0)) return say('No language server for this file.')
        say(null)
        void work(view, known, mayOpen)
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
      onSave: boolean,
    ): Promise<Answer<ReturnType<typeof toChanges>>> => {
      const options = { insertSpaces: view.state.facet(indentUnit) !== '\t', tabSize: view.state.tabSize, onSave }
      const answer = await known.ask((client, open) => client('FormatDocument', { ...open, ...options }))
      if (answer._tag === 'Failed') return answer
      const text = answer.doc.toString()
      const changes = toChanges(text, answer.value)
      return { ...answer, value: changes?.flatMap((change) => finer(text, change)) ?? null }
    }

    const toChat = (text: string) => {
      if (place.threadId === null) return say('Open a chat first.')
      const draft = draftAtom(place.threadId)
      registry.set(draft, addToDraft(registry.get(draft), text))
      registry.set(revealChatAtom, undefined)
      requestAnimationFrame(() => document.querySelector<HTMLElement>('textarea[aria-label="Message"]')?.focus())
    }

    return {
      goToDefinition: (at: number) => {
        const clicked = views.get(file)?.state.doc
        void withView((view, _, mayOpen) => view.state.doc === clicked && goToDefinition(view, at, mayOpen))()
      },
      goToDefinitionHere: withView((view, _, mayOpen) => goToDefinition(view, view.state.selection.main.head, mayOpen)),
      findReferences: withView(async (view, known, mayOpen) => {
        const { main } = view.state.selection
        const word = nameAt(view.state, main.head)
        const position = positionIn(view.state.doc, word ? firstWordOf(view.state, word) : main.head)
        say('Looking…')
        const answer = current(await known.ask((client, open) => client('FindReferences', { ...open, position })))
        if (!answer) return
        const { complete, matches } = answer.value
        if (matches.length === 0) return say('No references found.')
        if (!mayOpen()) return say('References found. Ask again to see them.')
        say(null)
        list(word ? view.state.sliceDoc(word.from, word.to) : 'References', matches, complete)
      }),
      rename: withView(async (view, known) => {
        const word = nameAt(view.state, view.state.selection.main.head)
        if (!word) return say('Put the cursor on a name first.')
        const old = view.state.sliceDoc(word.from, word.to)
        const { doc } = view.state
        const position = positionIn(doc, firstWordOf(view.state, word))
        const { result } = showDialog(view, {
          label: 'Rename',
          input: { type: 'text', name: 'name', value: old, 'aria-label': 'New name', spellcheck: 'false' },
          submitLabel: 'Rename',
          focus: true,
          top: true,
        })
        // Without the `#`, so that typing over it doesn't make a private name public.
        const first = old.startsWith('#') ? 1 : 0
        view.dom.querySelector<HTMLInputElement>('.cm-dialog input[name=name]')?.setSelectionRange(first, old.length)
        const form = await result
        const typed = form && String(new FormData(form).get('name'))
        const name = word.isText ? typed : typed?.trim()
        view.focus()
        if (!name || name === old) return
        if (view.state.doc !== doc) return say('The text changed meanwhile. Try again.')
        const asked = openTexts()
        say('Looking…')
        const answer = current(await known.ask((client, open) => client('RenameSymbol', { ...open, position, name })))
        if (answer) await apply(answer.value.edits, `Renamed to ${name}`, asked, answer.value.complete)
      }),
      format: withView(async (view, known) => {
        if (view.state.readOnly) return say('This file is read-only.')
        const answer = current(await formatting(view, known, false))
        if (!answer) return
        if (!answer.value?.length) return say('Nothing to format.')
        buffers.edit(path, answer.doc, answer.value)
      }, false),
      /** Saves, formatted first when the user wants that and it doesn't take long. Says whether it could. */
      save: async (): Promise<boolean> => {
        const view = views.get(file)
        const known = openDocuments.get(file)
        if (registry.get(formatOnSaveAtom) && view && known && registry.get(unsavedAtom(file))) {
          const answer = await Promise.race([
            known.settled().then((state) => state && formatting(view, known, true)),
            new Promise<Answer<never>>((late) => setTimeout(late, 1_500, { _tag: 'Failed', why: 'It took too long.' })),
          ])
          if (answer?._tag === 'Answer' && answer.value?.length) buffers.edit(path, answer.doc, answer.value)
          const isSaved = await buffers.save(path)
          // Once: it often says no more than that the code isn't finished.
          if (isSaved && answer?._tag === 'Failed' && !hasFailed) {
            hasFailed = true
            say(`Saved, but not formatted. ${answer.why}`)
          }
          return isSaved
        }
        return buffers.save(path)
      },
      quickFixes: withView(async (view, known, mayOpen) => {
        const { main } = view.state.selection
        const { from, to } = view.state.doc.lineAt(main.head)
        const all = problemsIn(view.state)
        const near =
          all.find((one) => one.from <= main.to && one.to >= main.from) ??
          all.find((one) => one.from <= to && one.to >= from) ??
          main
        const range = rangeIn(view.state.doc, near)
        const asked = openTexts()
        const answer = current(await known.ask((client, open) => client('QuickFixes', { ...open, range })))
        if (!answer) return
        if (answer.value.length === 0) return say('No quick fix here.')
        if (!mayOpen()) return say('Quick fixes found. Ask again to see them.')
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
  }, [registry, call, applying, place, path, buffers, showOutside])
}
export type Actions = ReturnType<typeof useActions>

const NOT_KNOWN: Answer<never> = { _tag: 'Failed', why: 'No language server for this file.' }
