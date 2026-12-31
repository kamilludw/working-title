import { describe, expect, it } from 'vitest'
import { type Item, type ItemContent, ItemId, type ItemStatus } from '../src/shared/domain.ts'
import { lastPass as lastPassSince } from '../src/shared/transcript.ts'

let count = 0
const item = (content: ItemContent, status: ItemStatus = 'completed'): Item => ({
  id: ItemId.make(`${++count}`),
  at: count,
  status,
  content,
})
const check = (status: ItemStatus, command = 'pnpm test') => item({ _tag: 'Check', command, output: '' }, status)
const lastPass = (items: ReadonlyArray<Item>) => lastPassSince(items, null)
const said = (more: object = {}) => item({ _tag: 'UserMessage', text: 'Go on', ...more })

describe('when a failed check last passed', () => {
  const [passed, message, failed] = [check('completed'), said(), check('failed')]
  it('leads to the first message after that', () => {
    const later = [said(), check('failed'), said({ by: 'check' })]
    expect(lastPass([said(), passed, message, failed])).toEqual({ check: failed.id, at: passed.at, next: message.id })
    expect(lastPass([check('completed'), said(), passed, message, failed, ...later])).toEqual({
      ...{ check: later[1]?.id, at: passed.at, next: message.id },
    })
    // Its files are kept with the message that the app sent, too.
    const sent = said({ by: 'keepGoing' })
    expect(lastPass([passed, sent, failed])?.next).toBe(sent.id)
  })
  it('skips a message that was sent while the agent worked, as it has no files', () => {
    expect(lastPass([passed, said({ during: true }), message, failed])?.next).toBe(message.id)
    expect(lastPass([passed, said({ during: true }), failed])).toBeNull()
  })
  it('is not told when the files may have changed before that message', () => {
    // An agent that woke by itself, or the user, who put older files back.
    for (const between of [
      item({ _tag: 'FileChange', changes: [] }),
      item({ _tag: 'Command', command: 'sed -i s/a/b/ a.ts', output: '' }),
      item({ _tag: 'FilesRestored', to: 'x', changes: [] }),
      check('failed'),
    ])
      expect([between.content._tag, lastPass([passed, between, message, failed])]).toEqual([between.content._tag, null])
    expect(lastPass([passed, item({ _tag: 'AgentMessage', text: 'Done' }), message, failed])?.next).toBe(message.id)
    expect(lastPass([passed, message, item({ _tag: 'FileChange', changes: [] }), failed])?.next).toBe(message.id)
  })
  it('is not told when that was in the folder which the chat has left since', () => {
    const work = item({ _tag: 'FileChange', changes: [] })
    // At the end of a turn, before the check of the new folder.
    expect(lastPassSince([passed, message, work, failed], work.id)).toBeNull()
    // Or once that had failed, as in a fork with a worktree of its own.
    expect(lastPassSince([passed, message, work, failed], failed.id)).toBeNull()
    expect(lastPassSince([work, passed, message, failed], work.id)?.next).toBe(message.id)
  })
  it('is told only of the newest check, and of the same command', () => {
    expect(lastPass([passed, message, failed, said(), check('completed')])).toBeNull()
    expect(lastPass([passed, message, failed, said(), check('running')])).toBeNull()
    expect(lastPass([said(), failed])).toBeNull()
    expect(lastPass([check('completed', 'pnpm lint'), message, failed])).toBeNull()
  })
})
