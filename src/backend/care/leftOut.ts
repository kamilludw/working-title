import { randomUUID } from 'node:crypto'
import { Effect } from 'effect'
import { requestIn } from '../../shared/asked.ts'
import { type Item, ItemId, isActive, type ThreadId } from '../../shared/domain.ts'
import type { Rejected } from '../../shared/rejected.ts'
import type { Threads, Work } from '../Threads.ts'
import { saysDone } from './rounds.ts'

/** The user has watched a shorter one. */
const LONG = 60 * 60_000
const MOST = 3
const QUESTION =
  'What should I know about this run that your last answer did not tell me? Choices you made for me, things left out or unfinished, anything you or your agents meant to tell me, anything you need from me. Only what would change what I do next: at most 3 numbered items, one line each, most important first. If there is nothing like that, reply only "Nothing."'

const MARK = /^\s*(?:\d+[.)]|[-*•])\s+/
/** The lines of an answer, without their numbers or what may stand around them. */
export const linesIn = (answer: string): ReadonlyArray<string> => {
  if (/^[\W\d]*nothing(?: else)?\W*(?:[.!\n]|$)/i.test(answer)) return []
  const all = answer.split('\n')
  const first = all.findIndex((line) => MARK.test(line))
  if (first < 0) return all.flatMap((line) => line.trim() || []).slice(0, MOST)
  const lines: Array<string> = []
  let isOver = false
  for (const line of all.slice(first)) {
    const text = line.replace(MARK, '').trim()
    if (text === '') isOver = true
    else if (MARK.test(line)) {
      lines.push(text)
      isOver = false
    } else if (!isOver || /^\s/.test(line)) lines.push(`${lines.pop()} ${text}`)
  }
  return lines.slice(0, MOST)
}

/** Asks the agent of a chat that is done what the reply to a long run left out, and puts that below it. */
export const askLeftOut = Effect.fnUntraced(function* (
  threads: Threads['Service'],
  id: ThreadId,
  {
    hasChanged,
    itemsOf,
  }: {
    readonly hasChanged: (work: Work) => Effect.Effect<boolean, Rejected>
    readonly itemsOf: (id: ThreadId) => Effect.Effect<ReadonlyArray<Item>, Rejected>
  },
) {
  const { state } = yield* threads.findThread(id)
  if (state._tag !== 'Idle' || (yield* threads.isHalted(id))) return
  const items = yield* itemsOf(id)
  const since = requestIn(items)
  const run = items.slice(items.findIndex((item) => item.id === since))
  const reply = run.findLast(({ content }) => content._tag === 'AgentMessage')
  if (since === null || !run[0]?.at || !reply?.at || reply.at - run[0].at < LONG) return
  if (run.some(({ content }) => content._tag === 'LeftOut') || saysDone(items, 0)) return
  if ((yield* threads.isNeeded(id)) || !(yield* hasChanged({ threadId: id, since }))) return
  const lines = linesIn(yield* threads.askSide(id, QUESTION, []).pipe(Effect.orElseSucceed(() => '')))
  if (lines.length === 0 || isActive((yield* threads.findThread(id)).state)) return
  yield* threads.putItem(id, {
    id: ItemId.make(randomUUID()),
    status: 'completed',
    content: { _tag: 'LeftOut', lines },
  })
})
