import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { makeAttention } from '../src/main/attention.ts'
import { ThreadId } from '../src/shared/domain.ts'

const made = vi.hoisted((): Array<EventEmitter & { readonly options: object }> => [])
vi.mock('electron', () => ({
  Notification: class extends EventEmitter {
    readonly options: object
    constructor(options: object) {
      super()
      this.options = options
      made.push(this)
    }
    show() {}
    close() {}
  },
}))

const nothing = () => {}
const make = () => {
  const attention = makeAttention({
    openThread: nothing,
    showAll: nothing,
    showWindow: nothing,
    answer: nothing,
    onTray: nothing,
    onToDo: nothing,
    onTurns: nothing,
  })
  const notify = (sound: 'knock' | 'click' | null = null) => {
    attention.receive({
      _tag: 'Notify',
      threadId: ThreadId.make('t'),
      title: 't',
      body: 'b',
      sound,
      approvalId: null,
    })
    return made.at(-1)
  }
  return { attention, notify }
}

it('knows whether macOS refused the last notification', () => {
  vi.spyOn(console, 'error').mockImplementation(nothing)
  const { attention, notify } = make()
  // Not hearing of it is no refusal.
  notify()
  expect(attention.isRefused()).toBe(false)
  notify()?.emit('failed', {}, 'UNErrorDomain 1')
  expect(attention.isRefused()).toBe(true)
  notify()
  expect(attention.isRefused()).toBe(true)
  made.at(-1)?.emit('show')
  expect(attention.isRefused()).toBe(false)
})

it('names a sound that the app brings, and none when it is off', () => {
  const { notify } = make()
  for (const sound of ['knock', 'click'] as const) {
    const file = `${sound}.wav`
    expect(notify(sound)?.options).toMatchObject({ silent: false, sound: file })
    // A name that macOS doesn't find is silent.
    const bytes = readFileSync(join(import.meta.dirname, '../src/main/sounds', file))
    expect(bytes.toString('latin1', 0, 4)).toBe('RIFF')
  }
  expect(readFileSync(join(import.meta.dirname, '../electron-builder.yml'), 'utf8')).toContain(
    'extraResources: [{ from: src/main/sounds, to: . }]',
  )
  expect(notify()?.options).toMatchObject({ silent: true })
  expect(notify()?.options).not.toHaveProperty('sound')
})
