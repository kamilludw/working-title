import { useAtom, useAtomValue } from '@effect/atom-react'
import { Effect, Stream } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import type { FormEvent } from 'react'
import type { ItemId, ProjectId, ThreadId } from '../shared/domain.ts'
import type { NeverRule } from '../shared/rpc/neverRun.ts'
import { Backend } from './backend.ts'
import { useCall } from './call.ts'
import { submitOnKey } from './finishKey.ts'
import { useEditing, useFormDraft, useIsAdding } from './formDraft.ts'
import { IconButton } from './Icon.tsx'
import { holds } from './projectRows.ts'
import { openedProjectAtom } from './ui.ts'

const FIELD = 'rounded border border-line bg-panel px-2 py-1'

const watchedRules = Backend.runtime
  .atom(Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchNeverRules', undefined)))))
  .pipe(Atom.keepAlive)
const NO_RULES: ReadonlyArray<NeverRule> = []
const rulesAtom = Atom.make((get) => AsyncResult.getOrElse(get(watchedRules), () => NO_RULES))

type Draft = Omit<NeverRule, 'id'> & { readonly id: NeverRule['id'] | null }

const NeverRunForm = (props: {
  readonly rule: Draft
  readonly here: ProjectId
  /** To keep what is typed while the user looks elsewhere. */
  readonly keepAs: string
  readonly onClose: () => void
}) => {
  const { here, rule } = props
  const call = useCall()
  const { finish, form, kept } = useFormDraft(props.keepAs)
  const close = () => {
    finish()
    props.onClose()
  }
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const saved = {
      id: rule.id,
      projectId: fields.get('scope') === 'all' ? null : here,
      command: String(fields.get('command')),
      instead: String(fields.get('instead')),
    }
    if (await call((client) => client('SaveNeverRule', saved))) close()
  }
  return (
    <form ref={form} aria-label="Never run" className="w-full space-y-2 py-2" onSubmit={submit} onKeyDown={submitOnKey}>
      <div className="flex items-center gap-2">
        <label className="flex min-w-0 flex-1 items-center gap-2">
          <span className="w-16 shrink-0 text-muted">Never run</span>
          <input
            // biome-ignore lint/a11y/noAutofocus: the user just asked for this form.
            autoFocus={kept === null}
            required
            name="command"
            placeholder="git push --force"
            defaultValue={kept?.command ?? rule.command}
            className={`${FIELD} min-w-0 flex-1 font-mono`}
          />
        </label>
        <select
          name="scope"
          aria-label="For"
          defaultValue={kept?.scope ?? (rule.projectId === null ? 'all' : 'project')}
          className={FIELD}
        >
          <option value="project">This project</option>
          <option value="all">Every project</option>
        </select>
      </div>
      <label className="flex items-center gap-2">
        <span className="w-16 shrink-0 text-muted">Instead</span>
        <input
          name="instead"
          placeholder="Format only the files you changed."
          defaultValue={kept?.instead ?? rule.instead}
          className={`${FIELD} min-w-0 flex-1`}
        />
      </label>
      <div className="flex items-center gap-2">
        <button type="submit" className="rounded border border-line px-2 py-0.5 hover:bg-panel">
          Save
        </button>
        <button type="button" className="px-1 text-muted hover:text-text" onClick={close}>
          Cancel
        </button>
      </div>
    </form>
  )
}

/** The step of a chat that a rule is made from. Not in the row itself, which can fold away while the agent works. */
export const neverRunFromAtom = Atom.family((_: ThreadId) =>
  Atom.make<{ readonly step: ItemId; readonly command: string } | null>(null).pipe(Atom.keepAlive),
)

/** The form under the row that has the step. */
export const NeverRunHere = ({
  steps,
  threadId,
}: {
  readonly steps: ReadonlyArray<ItemId>
  readonly threadId: ThreadId
}) => {
  const [from, setFrom] = useAtom(neverRunFromAtom(threadId))
  const project = useAtomValue(openedProjectAtom)
  if (from === null || !project || !steps.includes(from.step)) return null
  const keepAs = `neverRun/from/${from.step}/${from.command}`
  return (
    <NeverRunForm
      key={keepAs}
      rule={{ id: null, projectId: project.id, command: from.command, instead: '' }}
      here={project.id}
      keepAs={keepAs}
      onClose={() => setFrom(null)}
    />
  )
}

const listOf = (projectId: ProjectId) => `neverRun/${projectId}`
const isFor = (projectId: ProjectId) => (rule: NeverRule) => rule.projectId === null || rule.projectId === projectId
/** Also a new one that is being written. */
export const useHasNeverRules = (projectId: ProjectId) => {
  const found = holds(useAtomValue(watchedRules), (rules) => rules.some(isFor(projectId)))
  return useIsAdding(listOf(projectId)) || found
}
/** What agents never run in a project, also because of a rule for all of them. */
export const NeverRules = ({ projectId }: { readonly projectId: ProjectId }) => {
  const rules = useAtomValue(rulesAtom).filter(isFor(projectId))
  const call = useCall()
  const list = listOf(projectId)
  const [editing, setEditing] = useEditing(
    list,
    rules.map(({ id }) => id),
  )
  const close = () => setEditing(null)
  return (
    <div data-keep>
      <ul>
        {rules.map((rule) =>
          editing === rule.id ? (
            <li key={rule.id}>
              <NeverRunForm rule={rule} here={projectId} keepAs={`${list}/${rule.id}`} onClose={close} />
            </li>
          ) : (
            <li key={rule.id} className="flex items-center gap-1">
              <code className="max-w-[50%] shrink-0 truncate">{rule.command}</code>
              <span className="min-w-0 flex-1 truncate px-1 text-muted">{rule.instead}</span>
              {rule.projectId === null && <span className="shrink-0 px-1 text-xs text-muted">Every project</span>}
              <IconButton icon="pencil" label={`Change ${rule.command}`} onClick={() => setEditing(rule.id)} />
              <IconButton
                icon="trash"
                label={`Let agents run ${rule.command}`}
                onClick={() => void call((client) => client('DeleteNeverRule', { id: rule.id }))}
              />
            </li>
          ),
        )}
      </ul>
      {editing === 'new' ? (
        <NeverRunForm
          rule={{ id: null, projectId, command: '', instead: '' }}
          here={projectId}
          keepAs={`${list}/new`}
          onClose={close}
        />
      ) : (
        editing === null && (
          <button
            type="button"
            data-otherwise
            className="rounded border border-line px-2 py-0.5 hover:bg-panel"
            onClick={() => setEditing('new')}
          >
            Add command
          </button>
        )
      )}
    </div>
  )
}
