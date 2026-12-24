import { useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { useEffect, useMemo, useRef } from 'react'
import { type CommandId, commandOf, type Shortcuts, shortcutsWith } from '../shared/commands.ts'
import { DEFAULT_PREFERENCES } from '../shared/preferences.ts'
import { isShortcut } from '../shared/shortcuts.ts'
import { preferencesAtom } from './backend.ts'

/** What a command does while something is on screen, with a shortcut or from the palette. */
export interface AppCommand {
  readonly id: CommandId
  /** What it does now, when that can be said better than in the list of all commands. */
  readonly title?: string
  /** Whether the shortcut is for this command now. If not, whatever has the focus gets it. */
  readonly when?: () => boolean
  readonly run: () => void
}

const registered = new Set<{ current: ReadonlyArray<AppCommand> }>()

/** Offers commands for as long as the component is shown. */
export const useAppCommands = (commands: ReadonlyArray<AppCommand>) => {
  const latest = useRef(commands)
  latest.current = commands
  useEffect(() => {
    registered.add(latest)
    return () => void registered.delete(latest)
  }, [])
}
export const appCommands = () => [...registered].flatMap(({ current }) => current)

let shortcuts = shortcutsWith(DEFAULT_PREFERENCES.shortcuts.changed)
/** The keys of a command now. The whole window is drawn again when they change. */
export const keysOf = (id: CommandId) => shortcuts[id]
/** For a tooltip: `Terminal ⌘J`. */
export const withKeys = (label: string, id: CommandId) => [label, keysOf(id)].filter(Boolean).join(' ')
export const isCommand = (event: KeyboardEvent, id: CommandId) => isShortcut(event, keysOf(id))

/** Whether the focus is in something that uses these keys itself, and says so with `data-own-keys="⌘K ⌘F"`, or `all`. */
const belongsToFocus = (event: KeyboardEvent) => {
  const owner = event.target instanceof Element && event.target.closest<HTMLElement>('[data-own-keys]')
  if (!owner) return false
  const { ownKeys } = owner.dataset
  return ownKeys === 'all' || ownKeys?.split(' ').some((keys) => isShortcut(event, keys))
}

/** Runs the command that belongs to a shortcut, wherever the focus is, also in the preview's page. */
export const useShortcuts = (): Shortcuts => {
  const preferences = useAtomValue(preferencesAtom)
  const { changed } = AsyncResult.getOrElse(preferences, () => DEFAULT_PREFERENCES).shortcuts
  const current = useMemo(() => shortcutsWith(changed), [changed])
  // Not in an effect: what is drawn next reads it.
  shortcuts = current
  // For the menu, and for the preview's page.
  useEffect(() => window.bridge.setShortcuts(current), [current])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented || belongsToFocus(event)) return
      const command = appCommands().findLast(({ id, when }) => isCommand(event, id) && when?.() !== false)
      if (!command) return
      event.preventDefault()
      event.stopPropagation()
      if (event.repeat || (!commandOf(command.id).overDialog && document.querySelector('dialog[open]'))) return
      command.run()
    }
    window.addEventListener('keydown', onKeyDown, true)
    const forget = window.bridge.preview.onKey((press) =>
      window.dispatchEvent(new KeyboardEvent('keydown', { ...press, cancelable: true })),
    )
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      forget()
    }
  }, [])
  return current
}

/** What a command is called now. */
export const titleOf = ({ id, title }: AppCommand) => title ?? commandOf(id).title
