import { RegistryContext, useAtomRefresh, useAtomValue } from '@effect/atom-react'
import { Effect, Exit } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { type FormEvent, type ReactNode, useContext, useState } from 'react'
import type { ProjectId } from '../shared/domain.ts'
import { count } from '../shared/markdown.ts'
import { askToTidy, fullness, type IndexSize, UNOPENED_DAYS } from '../shared/memoryIndex.ts'
import type { ClaudesMemory, MemoryNote, SharedDoc, SharedSkill } from '../shared/rpc/context.ts'
import { About } from './About.tsx'
import {
  claudesMemoryAtom,
  docAtom,
  mcpServersAtom,
  memoryAtom,
  send,
  sharedSkillsAtom,
  unopenedAtom,
} from './backend.ts'
import { messageOf, useCall } from './call.ts'
import { DocEditor, editedAtom } from './DocEditor.tsx'
import { useEditing, useFormDraft } from './formDraft.ts'
import { Icon, IconButton } from './Icon.tsx'
import { holds } from './projectRows.ts'
import { draftsAtom, openedAtom } from './ui.ts'

const INSTRUCTIONS: SharedDoc = { _tag: 'Instructions' }
const FIELD = 'min-w-0 rounded border border-line bg-panel px-2 py-1'

/** One line that opens an editor below it. */
const Foldable = (props: {
  readonly title: string
  readonly detail?: string
  readonly warning?: string | null
  readonly hint?: string | false
  readonly at?: string
  /** Beside the line. */
  readonly action?: ReactNode
  readonly children: () => ReactNode
}) => {
  const [open, setOpen] = useState(false)
  return (
    <li>
      <div className="flex items-center">
        <button
          type="button"
          // Once the one above is deleted. The next bin would take unsaved text along.
          data-next
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-center gap-2 rounded py-1 text-left hover:text-text"
          onClick={() => setOpen(!open)}
        >
          <Icon name="chevron" className={`text-muted transition-transform ${open ? 'rotate-90' : ''}`} />
          <span className="min-w-0 truncate" title={props.title}>
            {props.title}
          </span>
          {/* A warning is read whole, also beside a long name. */}
          <span className={`min-w-0 grow ${props.warning ? 'basis-1/2 text-warn' : 'basis-0 truncate text-muted'}`}>
            {props.warning ?? props.detail}
          </span>
          {/* The name goes first in a small window. */}
          {props.hint && (
            <span className="min-w-0 shrink-[9999] truncate text-muted" title={props.hint}>
              {props.hint}
            </span>
          )}
          <span className="shrink-0 text-muted">{props.at}</span>
        </button>
        {props.action}
      </div>
      {open && <div className="py-1 pl-5.5">{props.children()}</div>}
    </li>
  )
}

/** Equal documents are the same object, so that an atom can be looked up by one. */
const docs = new Map<string, SharedDoc>()
const same = (doc: SharedDoc) => {
  const key = JSON.stringify(doc)
  const known = docs.get(key) ?? doc
  docs.set(key, known)
  return known
}

const day = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' })

/** Offers to share the notes that Claude takes outside this app. */
const ClaudesNotes = ({ onUsed, projectId }: { readonly onUsed: () => void; readonly projectId: ProjectId }) => {
  const atom = claudesMemoryAtom(projectId)
  const claudes = AsyncResult.getOrElse(useAtomValue(atom), () => null)
  const refresh = useAtomRefresh(atom)
  const call = useCall()
  const [isBusy, setBusy] = useState(false)
  if (claudes?._tag !== 'Apart') return null
  const share = async () => {
    setBusy(true)
    await call((client) => client('UseClaudesMemory', { projectId }))
    setBusy(false)
    refresh()
    onUsed()
  }
  return (
    <button
      type="button"
      disabled={isBusy}
      className="mt-1 rounded border border-line px-2 py-0.5 text-left hover:bg-panel disabled:opacity-50"
      onClick={share}
    >
      Use Claude’s own memory ({count(claudes.notes, 'note')})
    </button>
  )
}

/** What the text below the notes says once they are Claude's too. */
export const aboutClaudes = (claudes: ClaudesMemory | null) => {
  if (claudes?._tag !== 'Used') return ''
  const { before } = claudes
  const name = before?.replace(/^.*\/|\.\d+\.old$/g, '')
  const kept = before && ` The folder used before is ${before}. To go back, put it in place of the link ${name}.`
  return ` Claude uses it outside this app too.${kept ?? ''}`
}

/** Has an agent make room in the index: a new chat, with the request in its message box. */
const TidyUp = (props: {
  readonly index: IndexSize
  readonly unopened: ReadonlyArray<string>
  readonly projectId: ProjectId
}) => {
  const { index, projectId, unopened } = props
  const registry = useContext(RegistryContext)
  const call = useCall()
  const tidy = () =>
    call((client) =>
      client('CreateThread', { projectId }).pipe(
        Effect.tap(({ id }) =>
          Effect.sync(() => {
            registry.set(draftsAtom, { id, message: { text: askToTidy(index, unopened), images: [] } })
            registry.set(openedAtom, id)
          }),
        ),
      ),
    )
  return (
    <button type="button" className="mt-1 mr-2 rounded border border-line px-2 py-0.5 hover:bg-panel" onClick={tidy}>
      Tidy up
    </button>
  )
}

const memoryDoc = (projectId: ProjectId, file: string) => same({ _tag: 'Memory', projectId, file })
/** Also text that isn't saved yet, and notes that Claude takes elsewhere. */
export const useHasMemory = (projectId: ProjectId) => {
  const typed = useAtomValue(editedAtom(memoryDoc(projectId, 'MEMORY.md')))
  const own = holds(useAtomValue(memoryAtom(projectId)), ({ index, notes }) => index !== null || notes.length > 0)
  const claudes = useAtomValue(claudesMemoryAtom(projectId))
  // Nothing says why those can't be read.
  const offered = !AsyncResult.isFailure(claudes) && holds(claudes, (it) => it !== null)
  if (typed || own || offered) return true
  return own === null || offered === null ? null : false
}
const NONE: ReadonlyArray<string> = []
/** What the agents remember about a project. */
export const MemoryNotes = ({ projectId }: { readonly projectId: ProjectId }) => {
  const atom = memoryAtom(projectId)
  const result = useAtomValue(atom)
  const unopened = AsyncResult.getOrElse(useAtomValue(unopenedAtom(projectId)), () => NONE)
  const refreshList = useAtomRefresh(atom)
  const refreshUnopened = useAtomRefresh(unopenedAtom(projectId))
  const refresh = () => {
    refreshList()
    refreshUnopened()
  }
  const registry = useContext(RegistryContext)
  const call = useCall()
  const docOf = (file: string) => memoryDoc(projectId, file)
  const typed = useAtomValue(editedAtom(docOf('MEMORY.md')))
  if (AsyncResult.isFailure(result)) return <p className="text-bad">{messageOf(result.cause)}</p>
  if (!AsyncResult.isSuccess(result)) return 'Loading…'
  const { index, notes } = result.value
  const warning = index && fullness(index)
  const reload = () => {
    for (const { file } of notes) registry.refresh(docAtom(docOf(file)))
    registry.refresh(docAtom(docOf('MEMORY.md')))
    refresh()
  }
  const edit = (file: string) => <DocEditor doc={docOf(file)} label={file} onSaved={refresh} />
  const remove = async ({ changedAt, file }: MemoryNote) => {
    const isGone = await call((client) => client('DeleteMemory', { projectId, file, changedAt }))
    if (isGone) registry.set(editedAtom(docOf(file)), null)
    for (const changed of [file, 'MEMORY.md']) registry.refresh(docAtom(docOf(changed)))
    refresh()
  }
  return (
    <>
      {notes.length === 0 && <p>None</p>}
      <ul data-keep>
        {notes.map((note) => (
          <Foldable
            key={note.file}
            title={note.name}
            detail={note.description}
            hint={unopened.includes(note.file) && `not opened in ${UNOPENED_DAYS} days`}
            at={day.format(note.changedAt)}
            action={<IconButton icon="trash" label={`Delete ${note.name}`} onClick={() => remove(note)} />}
          >
            {() => edit(note.file)}
          </Foldable>
        ))}
        {(notes.length > 0 || index || typed) && (
          <Foldable title="Index" detail="What agents see first" warning={warning}>
            {() => edit('MEMORY.md')}
          </Foldable>
        )}
      </ul>
      {warning && <TidyUp projectId={projectId} index={index} unopened={unopened} />}
      <ClaudesNotes projectId={projectId} onUsed={reload} />
    </>
  )
}

const ServerForm = (props: { readonly onAdded: () => void; readonly onClose: () => void }) => {
  const registry = useContext(RegistryContext)
  const [refusal, setRefusal] = useState<string | null>(null)
  const { finish, form, kept } = useFormDraft('mcp/new')
  const close = () => {
    finish()
    props.onClose()
  }
  const add = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const of = (field: string) => String(fields.get(field)).trim()
    const needs = of('needs')
      .split(/[\s,]+/)
      .filter(Boolean)
    setRefusal(null)
    const server = { name: of('name'), runs: of('runs'), needs }
    const added = await send(registry, (client) => client('AddMcpServer', server))
    if (Exit.isSuccess(added)) close()
    else setRefusal(messageOf(added.cause))
    props.onAdded()
  }
  return (
    <form ref={form} className="flex flex-wrap gap-2 pt-1" onSubmit={add}>
      <input
        // biome-ignore lint/a11y/noAutofocus: the user just asked for this form.
        autoFocus={kept === null}
        required
        name="name"
        defaultValue={kept?.name}
        aria-label="Name"
        placeholder="Name"
        className={`${FIELD} w-32`}
      />
      <input
        required
        name="runs"
        defaultValue={kept?.runs}
        aria-label="Command or address"
        placeholder="npx -y some-server, or https://…"
        className={`${FIELD} flex-1 basis-60`}
      />
      <input
        name="needs"
        defaultValue={kept?.needs}
        aria-label="Variables"
        title="Names of variables your shell sets, such as GITHUB_TOKEN. Never the secret itself."
        placeholder="Variables it needs"
        className={`${FIELD} w-44`}
      />
      <button type="submit" className="rounded border border-line px-2 hover:bg-panel">
        Add
      </button>
      <button type="button" className="px-1 text-muted hover:text-text" onClick={close}>
        Cancel
      </button>
      {refusal !== null && (
        <p role="alert" className="basis-full text-xs text-bad">
          {refusal}
        </p>
      )}
      <div className="basis-full">
        <About>
          The command that starts it, or its web address. If it needs a secret, give the name of the variable that your
          shell sets, such as GITHUB_TOKEN, never the secret itself. A web address takes one, sent as a bearer token.
        </About>
      </div>
    </form>
  )
}

const McpServers = () => {
  const result = useAtomValue(mcpServersAtom)
  const refresh = useAtomRefresh(mcpServersAtom)
  const call = useCall()
  const [adding, setAdding] = useEditing('mcp', [])
  if (AsyncResult.isFailure(result)) return <p className="text-bad">{messageOf(result.cause)}</p>
  const servers = AsyncResult.getOrElse(result, () => [])
  const remove = async (name: string) => {
    if (!(await window.bridge.confirmDeleteForGood('MCP server', name))) return
    await call((client) => client('RemoveMcpServer', { name }))
    refresh()
  }
  return (
    <div data-keep>
      <ul>
        {servers.map(({ isValid, name, needs, runs }) => (
          <li key={name} className="flex items-center gap-2 py-0.5">
            <span className="shrink-0">{name}</span>
            <code className="min-w-0 flex-1 truncate font-mono text-xs text-muted" title={runs}>
              {runs}
            </code>
            {!isValid && <span className="shrink-0 text-xs text-warn">Not valid, so agents don’t get it</span>}
            {needs
              .filter(({ isSet }) => !isSet)
              .map((need) => (
                <span key={need.name} className="shrink-0 text-xs text-warn">
                  {need.name} is not set
                </span>
              ))}
            <IconButton icon="trash" label={`Delete ${name}`} onClick={() => remove(name)} />
          </li>
        ))}
      </ul>
      {adding ? (
        <ServerForm onAdded={refresh} onClose={() => setAdding(null)} />
      ) : (
        <button
          type="button"
          data-otherwise
          className="mt-1 rounded border border-line px-2 py-0.5 hover:bg-panel"
          onClick={() => setAdding('new')}
        >
          Add server
        </button>
      )}
    </div>
  )
}

const LACKS = {
  NoDescription: 'Codex can’t use it: no description',
  IsLink: 'Codex can’t use it: SKILL.md is a link',
  NameTooLong: 'Codex can’t use it: its name is over 64 characters',
  IsHidden: 'Codex can’t use it: the folder’s name begins with a dot',
  OtherCase: 'Codex can’t use it: SKILL.md has to be in capitals',
} satisfies Record<NonNullable<SharedSkill['codexLacksIt']>, string>

const Skills = () => {
  const skills = useAtomValue(sharedSkillsAtom)
  const refresh = useAtomRefresh(sharedSkillsAtom)
  if (AsyncResult.isFailure(skills)) return <p className="text-bad">{messageOf(skills.cause)}</p>
  const found = AsyncResult.getOrElse(skills, () => [])
  if (found.length === 0) return <p className="text-muted">None in ~/.agents/skills.</p>
  return (
    <ul>
      {found.map(({ codexLacksIt, name }) => (
        <Foldable key={name} title={name} warning={codexLacksIt && LACKS[codexLacksIt]}>
          {() => <DocEditor doc={same({ _tag: 'Skill', name })} label={`SKILL.md of ${name}`} onSaved={refresh} />}
        </Foldable>
      ))}
    </ul>
  )
}

const Block = (props: { readonly title: string; readonly about: string; readonly children: ReactNode }) => (
  <section aria-label={props.title} className="border-t border-line py-4 first:border-t-0 first:pt-0">
    <h2 className="font-semibold">{props.title}</h2>
    <div className="pb-2">
      <About>{props.about}</About>
    </div>
    {props.children}
  </section>
)

/** Everything in `~/.agents`. Memory belongs to a project, so it is on the project's page. */
export const SharedContext = () => (
  <>
    <Block
      title="Instructions"
      about="What every agent is told at the start of every chat, in every project, such as how you like to work. Kept in ~/.agents/AGENTS.md. What only matters to one project belongs in an AGENTS.md in that project’s folder."
    >
      <DocEditor doc={INSTRUCTIONS} label="Instructions" placeholder="For every agent, in every project" />
    </Block>
    <Block
      title="MCP servers"
      about="Programs and services that give agents more tools, such as Jira or a database. Claude and Codex both get them. Each one takes some of the context of every chat."
    >
      <McpServers />
    </Block>
    <Block
      title="Skills"
      about="Ways of working that agents look up when they need them, or that you choose by starting a message with /. The description at the top of each says when to use it. Kept in ~/.agents/skills."
    >
      <Skills />
    </Block>
    <p className="text-muted">
      New chats get changes at once. Open ones get changed instructions with their next message, the rest after half an
      hour without work or when the app starts again.
    </p>
  </>
)
