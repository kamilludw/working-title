import { useAtomValue } from '@effect/atom-react'
import type { FormEvent } from 'react'
import type { Project, ProjectId } from '../shared/domain.ts'
import { KNOWN } from '../shared/placeholders.ts'
import type { Template } from '../shared/rpc/start.ts'
import { useCall } from './call.ts'
import { submitOnKey } from './finishKey.ts'
import { useEditing, useFormDraft, useIsAdding } from './formDraft.ts'
import { IconButton } from './Icon.tsx'
import { holds } from './projectRows.ts'
import { templatesAtom, watchedTemplates } from './startAtoms.ts'

const FIELD = 'rounded border border-line bg-panel px-2 py-1'
type Draft = Omit<Template, 'id'> & { readonly id: Template['id'] | null }

export const TemplateForm = (props: {
  readonly template: Draft
  /** Lets the user choose between this project and all of them. */
  readonly project?: Project | undefined
  /** To keep what is typed while the user looks elsewhere. */
  readonly keepAs?: string
  readonly onClose: () => void
}) => {
  const { project, template } = props
  const call = useCall()
  const { finish, form, kept } = useFormDraft(props.keepAs ?? null)
  const close = () => {
    finish()
    props.onClose()
  }
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const saved = {
      id: template.id,
      projectId: project ? (fields.get('scope') === 'all' ? null : project.id) : template.projectId,
      name: String(fields.get('name')),
      text: String(fields.get('text')),
    }
    if (await call((client) => client('SaveTemplate', saved))) close()
  }
  return (
    <form ref={form} aria-label="Template" className="w-full space-y-2 py-2" onSubmit={submit} onKeyDown={submitOnKey}>
      <div className="flex gap-2">
        <input
          // biome-ignore lint/a11y/noAutofocus: the user just asked for this form.
          autoFocus={kept === null}
          required
          name="name"
          aria-label="Name"
          placeholder="Name"
          defaultValue={kept?.name ?? template.name}
          className={`${FIELD} min-w-0 flex-1`}
        />
        {project && (
          <select name="scope" aria-label="For" defaultValue={kept?.scope ?? 'all'} className={FIELD}>
            <option value="all">Every project</option>
            <option value="project">{project.name}</option>
          </select>
        )}
      </div>
      <textarea
        required
        name="text"
        aria-label="Template message"
        placeholder="Fix {{ticket}}. Check {{what to check}} first."
        defaultValue={kept?.text ?? template.text}
        className={`${FIELD} field-sizing-content max-h-[50vh] min-h-24 w-full resize-none`}
      />
      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" className="rounded border border-line px-2 py-0.5 hover:bg-panel">
          Save
        </button>
        <button type="button" className="px-1 text-muted hover:text-text" onClick={close}>
          Cancel
        </button>
        <span className="ml-auto text-xs text-muted">
          {KNOWN.map((name) => `{{${name}}}`).join(' ')} or {'{{your own blank}}'}
        </span>
      </div>
    </form>
  )
}

const listOf = (projectId: ProjectId | null) => `template/${projectId}`
/** Also a new one that is being written. */
export const useHasTemplates = (projectId: ProjectId) => {
  const found = holds(useAtomValue(watchedTemplates), (all) => all.some((it) => it.projectId === projectId))
  return useIsAdding(listOf(projectId)) || found
}
/** The templates of a project, or those that every project has. */
export const Templates = ({ projectId }: { readonly projectId: ProjectId | null }) => {
  const templates = useAtomValue(templatesAtom).filter((template) => template.projectId === projectId)
  const call = useCall()
  const list = listOf(projectId)
  const [editing, setEditing] = useEditing(
    list,
    templates.map(({ id }) => id),
  )
  const close = () => setEditing(null)
  const remove = async ({ id, name }: Template) =>
    (await window.bridge.confirmDeleteForGood('template', name)) &&
    (await call((client) => client('DeleteTemplate', { id })))
  return (
    <div data-keep>
      <ul>
        {templates.map((template) =>
          editing === template.id ? (
            <li key={template.id}>
              <TemplateForm template={template} keepAs={`${list}/${template.id}`} onClose={close} />
            </li>
          ) : (
            <li key={template.id} className="flex items-center gap-1">
              <span className="max-w-[50%] shrink-0 truncate">{template.name}</span>
              <span className="min-w-0 flex-1 truncate px-1 text-muted">{template.text}</span>
              <IconButton icon="pencil" label={`Change ${template.name}`} onClick={() => setEditing(template.id)} />
              <IconButton icon="trash" label={`Delete ${template.name}`} onClick={() => void remove(template)} />
            </li>
          ),
        )}
      </ul>
      {editing === 'new' ? (
        <TemplateForm template={{ id: null, projectId, name: '', text: '' }} keepAs={`${list}/new`} onClose={close} />
      ) : (
        editing === null && (
          <button
            type="button"
            data-otherwise
            className="rounded border border-line px-2 py-0.5 hover:bg-panel"
            onClick={() => setEditing('new')}
          >
            Add template
          </button>
        )
      )}
    </div>
  )
}
