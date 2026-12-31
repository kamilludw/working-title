import { describe, expect, it } from 'vitest'
import { type Item, type ItemContent, ItemId, type ItemStatus } from '../src/shared/domain.ts'
import { lastPass } from '../src/shared/transcript.ts'

let count = 0
const item = (content: ItemContent, status: ItemStatus = 'completed'): Item => ({
  id: ItemId.make(`${++count}`),
  at: count,
  status,
  content,
})
const check = (status: ItemStatus, command = 'pnpm test') => item({ _tag: 'Check', command, output: '' }, status)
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
  it('is told only of the newest check, and of the same command', () => {
    expect(lastPass([passed, message, failed, said(), check('completed')])).toBeNull()
    expect(lastPass([passed, message, failed, said(), check('running')])).toBeNull()
    expect(lastPass([said(), failed])).toBeNull()
    expect(lastPass([check('completed', 'pnpm lint'), message, failed])).toBeNull()
  })
})
