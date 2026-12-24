import { useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { type KeyboardEvent, useRef, useState } from 'react'
import {
  type ChangedKeys,
  COMMANDS,
  type Command,
  type CommandId,
  changeKeys,
  commandOf,
  problemWith,
  type Shortcuts,
} from '../shared/commands.ts'
import { written } from '../shared/shortcuts.ts'
import { type Call, preferencesAtom } from './backend.ts'
import { editorUse } from './editor.ts'
import { IconButton } from './Icon.tsx'

/** What the user is doing with a command's keys. */
type Choosing = { readonly id: CommandId } & (
  | { readonly _tag: 'Pressing' }
  | { readonly _tag: 'Refused'; readonly why: string }
  /** The user can have them all the same. */
  | { readonly _tag: 'Taken'; readonly why: string; readonly keys: string }
)

const Row = (props: {
  readonly command: Command
  readonly keys: string | undefined
  readonly choosing: Choosing | null
  readonly onChoosing: (choosing: Choosing | null) => void
  /** Null for none. */
  readonly onChange: (keys: string | null) => void
  readonly shortcuts: Shortcuts
}) => {
  const { choosing, command, keys, onChange, onChoosing } = props
  const { id, keys: standard, title } = command
  const button = useRef<HTMLButtonElement>(null)
  const pressing = choosing?._tag === 'Pressing'

  const choose = (wanted: string, anyway = false) => {
    if (wanted === keys) return onChoosing(null)
    const problem = problemWith(id, wanted, props.shortcuts)
    if (problem?._tag === 'Refused') return onChoosing({ id, ...problem })
    const why = problem
      ? `${wanted} is “${commandOf(problem.by).title}”.`
      : wanted === standard || commandOf(id).group === 'Changes'
        ? null
        : editorUse(wanted)
    if (why !== null && !anyway) return onChoosing({ id, _tag: 'Taken', why, keys: wanted })
    onChoosing(null)
    onChange(wanted)
  }
  const onKeyDown = (event: KeyboardEvent) => {
    if (!pressing) return
    // Tab leaves, which ends it.
    if (event.key === 'Tab' && !event.metaKey && !event.ctrlKey && !event.altKey) return
    event.preventDefault()
    event.stopPropagation()
    if (event.repeat) return
    const pressed = written(event.nativeEvent)
    if (pressed === 'Esc') onChoosing(null)
    else if (pressed !== null) choose(pressed)
  }
  const focus = () => button.current?.focus()
  return (
    <li>
      <div data-row className="flex items-center rounded pl-2 hover:bg-panel">
        <span className="min-w-0 flex-1 truncate">{title}</span>
        <button
          ref={button}
          type="button"
          aria-label={pressing ? `Press the keys for ${title}` : `${title}: ${keys ?? 'no keys'}`}
          data-own-keys={pressing ? 'all' : undefined}
          className={`min-w-16 rounded border px-2 py-0.5 text-xs ${pressing ? 'border-accent text-accent' : `border-line hover:bg-line ${keys === undefined ? 'text-muted' : ''}`}`}
          onClick={() => onChoosing(pressing ? null : { id, _tag: 'Pressing' })}
          onKeyDown={onKeyDown}
          onBlur={() => pressing && onChoosing(null)}
        >
          {pressing ? 'Press keys' : (keys ?? 'Add')}
        </button>
        <IconButton
          icon="undo"
          label={`Reset ${title}`}
          title={`Reset to ${standard ?? 'no keys'}`}
          style={{ visibility: keys === standard ? 'hidden' : undefined }}
          onClick={() => {
            focus()
            if (standard === undefined) onChange(null)
            else choose(standard)
          }}
        />
        <IconButton
          icon="trash"
          label={`Remove the keys of ${title}`}
          title="Remove"
          style={{ visibility: keys === undefined ? 'hidden' : undefined }}
          onClick={() => {
            focus()
            onChoosing(null)
            onChange(null)
          }}
        />
      </div>
      {choosing && !pressing && (
        <p role="alert" className="flex items-center justify-end gap-2 pt-0.5 pr-14 pb-1 text-xs text-warn">
          {choosing.why}
          {choosing._tag === 'Taken' && (
            <button
              type="button"
              className="rounded border border-line px-2 py-0.5 text-text hover:bg-panel"
              onClick={() => {
                focus()
                choose(choosing.keys, true)
              }}
            >
              Use it here
            </button>
          )}
        </p>
      )}
    </li>
  )
}

/** Every command with its keys, and other ones for those who want them. */
export const ShortcutSettings = (props: {
  readonly shortcuts: Shortcuts
  readonly call: (request: Call) => Promise<boolean>
}) => {
  const { shortcuts } = props
  const preferences = useAtomValue(preferencesAtom)
  const [query, setQuery] = useState('')
  const [choosing, setChoosing] = useState<Choosing | null>(null)
  /** What there was before everything was reset. */
  const [before, setBefore] = useState<ChangedKeys | null>(null)
  if (!AsyncResult.isSuccess(preferences)) return null
  const { changed } = preferences.value.shortcuts

  const save = (changed: ChangedKeys) =>
    void props.call((client) => client('SetPreferences', { changes: { shortcuts: { changed } } }))
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const found = COMMANDS.filter(({ group, id, title }) => {
    const text = `${title} ${group} ${shortcuts[id] ?? ''}`.toLowerCase()
    return words.every((word) => text.includes(word))
  })
  const isStandard = Object.keys(changed).length === 0
  return (
    <div className="space-y-4">
      <p className="text-muted">
        The keys of every command. Click a command’s keys to press others, or the bin to have none. Most commands are
        also in the command palette{shortcuts.palette && ` (${shortcuts.palette})`} whenever they can be used.
      </p>
      <div className="flex gap-2">
        <input
          type="search"
          data-row
          aria-label="Search shortcuts"
          placeholder="Search"
          className="min-w-0 flex-1 rounded border border-line bg-panel px-2 py-1"
          value={query}
          onChange={({ target }) => setQuery(target.value)}
        />
        <button
          type="button"
          disabled={isStandard && before === null}
          className="rounded border border-line px-2 py-0.5 hover:bg-panel disabled:opacity-40"
          onClick={() => {
            setChoosing(null)
            setBefore(isStandard ? null : changed)
            save(isStandard ? (before ?? {}) : {})
          }}
        >
          {isStandard && before !== null ? 'Undo' : 'Reset all'}
        </button>
      </div>
      {[...Map.groupBy(found, ({ group }) => group)].map(([group, commands]) => (
        <section key={group} aria-label={group}>
          <h2 className="px-2 pb-1 font-semibold">{group}</h2>
          <ul>
            {commands.map((command) => (
              <Row
                key={command.id}
                command={command}
                keys={shortcuts[command.id]}
                shortcuts={shortcuts}
                choosing={choosing?.id === command.id ? choosing : null}
                onChoosing={setChoosing}
                onChange={(keys) => save(changeKeys(changed, command.id, keys))}
              />
            ))}
          </ul>
        </section>
      ))}
      {found.length === 0 && <p className="px-2 text-muted">Nothing found.</p>}
    </div>
  )
}
