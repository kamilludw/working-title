import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { type Choice, makeQuit } from '../src/main/quit.ts'
import { ThreadId } from '../src/shared/domain.ts'
import type { BusyChat } from '../src/shared/host.ts'

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

const chats = (...titles: ReadonlyArray<string>): ReadonlyArray<BusyChat> =>
  titles.map((title) => ({
    threadId: ThreadId.make(title),
    title,
    project: 'shop',
    needsYou: false,
    hasTurn: true,
    works: true,
  }))

const setup = () => {
  const happened: Array<string> = []
  const answers: Array<(choice: Choice) => void> = []
  const quit = makeQuit({
    ask: (chats) => {
      happened.push(`asked about ${chats.map(({ title }) => title).join(', ')}`)
      return new Promise((resolve) => answers.push(resolve))
    },
    closeWindow: () => happened.push('closed'),
    leave: () => {
      happened.push('left')
      // As the backend goes, so do its chats.
      quit.setChats([])
    },
  })
  return {
    quit,
    happened,
    answer: async (choice: Choice) => {
      answers.at(-1)?.(choice)
      await vi.advanceTimersByTimeAsync(0)
    },
  }
}

it('quits at once while nothing is at work', () => {
  const { happened, quit } = setup()
  quit.ask()
  quit.ask()
  expect(happened).toEqual(['left'])
})

it('asks once while chats are at work, and stays when the user says so', async () => {
  const { answer, happened, quit } = setup()
  quit.setChats(chats('a', 'b'))
  quit.ask()
  quit.ask()
  expect(happened).toEqual(['asked about a, b'])
  await answer('cancel')
  quit.setChats([])
  expect(happened).toEqual(['asked about a, b'])
  quit.setChats(chats('c'))
  quit.ask()
  await answer('now')
  expect(happened.slice(1)).toEqual(['asked about c', 'left'])
})

it('can wait until they are done, unless the window is opened again', async () => {
  const { answer, happened, quit } = setup()
  quit.setChats(chats('a', 'b'))
  quit.ask()
  await answer('whenDone')
  expect(quit.waitsFor()).toBe(2)
  quit.setChats(chats('b'))
  quit.callOff()
  expect(quit.waitsFor()).toBeNull()
  quit.setChats([])
  expect(happened).toEqual(['asked about a, b', 'closed'])

  quit.setChats(chats('c'))
  quit.ask()
  await answer('whenDone')
  quit.setChats([])
  quit.setChats([])
  expect(happened.slice(2)).toEqual(['asked about c', 'closed', 'left'])
})

it('quits at once when they were done before the answer, or when asked to again', async () => {
  const early = setup()
  early.quit.setChats(chats('a'))
  early.quit.ask()
  early.quit.setChats([])
  await early.answer('whenDone')
  expect(early.happened).toEqual(['asked about a', 'left'])

  const again = setup()
  again.quit.setChats(chats('a'))
  again.quit.ask()
  await again.answer('whenDone')
  again.quit.ask()
  expect(again.happened).toEqual(['asked about a', 'closed', 'left'])
})

it('never holds up macOS as it shuts down, but asks again when that came to nothing', async () => {
  const { answer, happened, quit } = setup()
  quit.setChats(chats('a'))
  quit.shutdown()
  vi.advanceTimersByTime(61_000)
  quit.ask()
  expect(happened).toEqual(['asked about a'])
  quit.shutdown()
  quit.ask()
  await answer('cancel')
  expect(happened).toEqual(['asked about a', 'left'])
})
