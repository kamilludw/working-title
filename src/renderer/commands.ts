import { useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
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
  /** Not in the palette, which takes the focus that it is about. */
  readonly keysOnly?: true
  readonly run: () => void
}

const registered = new Set<{ current: ReadonlyArray<AppCommand> }>()
let changes = 0
const listeners = new Set<() => void>()
const changed = () => {
  changes++
  for (const listener of listeners) listener()
}
const listen = (listener: () => void) => {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

/** Offers commands for as long as the component is shown. */
export const useAppCommands = (commands: ReadonlyArray<AppCommand>) => {
  const latest = useRef(commands)
  latest.current = commands
  useEffect(() => {
    registered.add(latest)
    return () => void registered.delete(latest)
  }, [])
  // After it was added or taken out above.
  const shown = commands.map((command) => titleOf(command)).join('\n')
  useEffect(() => {
    changed()
    return changed
  }, [shown])
}
const appCommands = () => [...registered].flatMap(({ current }) => current)
/** Those of now, for what lists them: some only come once git has answered. */
export const useOffered = () => {
  useSyncExternalStore(listen, () => changes)
  return appCommands()
}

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

/** Runs the command that belongs to a shortcut, wherever the focus is. */
export const useShortcuts = (): Shortcuts => {
  const preferences = useAtomValue(preferencesAtom)
  const { changed } = AsyncResult.getOrElse(preferences, () => DEFAULT_PREFERENCES).shortcuts
  const current = useMemo(() => shortcutsWith(changed), [changed])
  // Not in an effect: what is drawn next reads it.
  shortcuts = current
  // For the menu.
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
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [])
  return current
}

/** What a command is called now. */
export const titleOf = ({ id, title }: AppCommand) => title ?? commandOf(id).title
