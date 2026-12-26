import { RegistryContext, useAtom, useAtomRefresh, useAtomValue } from '@effect/atom-react'
import { Effect } from 'effect'
import { AsyncResult, Atom, AtomRegistry } from 'effect/reactivity'
import { type KeyboardEvent, useContext, useRef } from 'react'
import type { SharedDoc } from '../shared/rpc/context.ts'
import { docAtom } from './backend.ts'
import { messageOf, useCall } from './call.ts'
import { saved } from './saved.ts'

const BUTTON = 'rounded border border-line px-2 py-0.5 hover:bg-panel disabled:opacity-50'

/** What isn't saved yet, kept while the user looks elsewhere. Null while it is as it was read. */
export const editedAtom = Atom.family((doc: SharedDoc) =>
  saved<{ readonly text: string; readonly version: string | null } | null>(`doc-${JSON.stringify(doc)}`, null),
)

/** Edits one of the texts that both agents read. `doc` has to stay the same object. */
export const DocEditor = (props: {
  readonly doc: SharedDoc
  readonly label: string
  readonly placeholder?: string
  readonly onSaved?: () => void
}) => {
  const atom = docAtom(props.doc)
  const result = useAtomValue(atom)
  const reload = useAtomRefresh(atom)
  const call = useCall()
  const unsaved = editedAtom(props.doc)
  const [edited, setEdited] = useAtom(unsaved)
  const registry = useContext(RegistryContext)
  const isSaving = useRef(false)
  if (AsyncResult.isFailure(result)) return <p className="text-bad">{messageOf(result.cause)}</p>
  if (!AsyncResult.isSuccess(result)) return <p className="text-muted">Loading…</p>
  const { text, version } = edited ?? result.value
  const save = async () => {
    // Not what was drawn last: keys can come faster than that.
    const sent = registry.get(unsaved)
    if (!sent) return
    isSaving.current = true
    const isSaved = await call((client) =>
      Effect.gen(function* () {
        const { text, version } = yield* client('SaveDoc', { doc: props.doc, ...sent })
        // What was typed meanwhile stays.
        registry.update(unsaved, (now) => now && { ...now, version })
        registry.refresh(atom)
        // Until then it has the text from before.
        yield* Effect.ignore(AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true }))
        registry.update(unsaved, (now) => (now?.text === text ? null : now))
      }),
    )
    isSaving.current = false
    if (isSaved) props.onSaved?.()
  }
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 's' || !(event.metaKey || event.ctrlKey)) return
    event.preventDefault()
    void save()
  }
  return (
    <div className="space-y-2">
      <textarea
        aria-label={props.label}
        spellCheck={false}
        placeholder={props.placeholder}
        className="field-sizing-content max-h-[60vh] min-h-24 w-full resize-none rounded-lg border border-line bg-panel px-3 py-2 font-mono text-xs"
        value={text}
        onChange={({ target }) => {
          const isAsRead = target.value === result.value.text && version === result.value.version
          // While it is being saved, what was read is about to be old.
          setEdited(isAsRead && !isSaving.current ? null : { text: target.value, version })
        }}
        onKeyDown={onKeyDown}
      />
      {edited && (
        <div className="flex gap-2">
          <button type="button" className={BUTTON} onClick={save}>
            Save
          </button>
          <button
            type="button"
            className={BUTTON}
            onClick={() => {
              setEdited(null)
              reload()
            }}
          >
            Reload
          </button>
        </div>
      )}
    </div>
  )
}
