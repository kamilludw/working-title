import { EventEmitter } from 'node:events'
import { expect, it, vi } from 'vitest'
import { makeAttention } from '../src/main/attention.ts'
import { ThreadId } from '../src/shared/domain.ts'

const made = vi.hoisted((): Array<EventEmitter> => [])
vi.mock('electron', () => ({
  Notification: class extends EventEmitter {
    constructor() {
      super()
      made.push(this)
    }
    show() {}
    close() {}
  },
}))

it('knows whether macOS refused the last notification', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const nothing = () => {}
  const attention = makeAttention({
    openThread: nothing,
    showAll: nothing,
    showWindow: nothing,
    answer: nothing,
    onWaiting: nothing,
    onToDo: nothing,
    onTurns: nothing,
  })
  const notify = () => {
    attention.receive({
      _tag: 'Notify',
      threadId: ThreadId.make('t'),
      title: 't',
      body: 'b',
      sound: false,
      approvalId: null,
    })
    return made.at(-1)
  }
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
