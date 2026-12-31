import { useAtomValue } from '@effect/atom-react'
import { useLayoutEffect, useRef } from 'react'
import { lineInstead, type QueuedId, type QueuedMessage } from '../shared/domain.ts'
import { besideSignIn, firstToSend, LATE } from '../shared/limits.ts'
import { momentOf } from '../shared/obstacleText.ts'
import type { LineMark, ListNow } from '../shared/oneByOne.ts'
import { Icon, IconButton, type IconName } from './Icon.tsx'
import { nowAtom } from './now.ts'
import { once } from './once.ts'

/** After a sleep it first waits a minute, so this has to be true of that too. */
const OVERDUE = 'Its time has passed. If it stays here, send it yourself'

const Moment = ({ at, missed, signIn }: QueuedMessage & { readonly at: number }) => {
  const late = useAtomValue(nowAtom) - at
  const isMissed = missed === true || late > LATE
  const plan =
    signIn !== undefined
      ? 'Goes by itself once this AWS profile works. Looks every minute, for 12 hours'
      : late > 120_000
        ? OVERDUE
        : 'Goes by itself if the app runs then'
  const why = missed
    ? 'Its time passed while the chat was in the archive, so it waits for you'
    : 'More than 12 hours late, so it waits for you'
  const what = signIn === undefined ? momentOf(at) : `${isMissed ? '' : 'after '}your AWS sign-in (${signIn})`
  return (
    <span className="flex max-w-3/5 shrink-0 items-center gap-1 pr-1 text-muted" title={isMissed ? why : plan}>
      {isMissed ? 'Missed' : <Icon name="history" />} <span className="truncate">{what}</span>
    </span>
  )
}

const MARKS: Readonly<Record<LineMark, { readonly icon: IconName; readonly says: string; readonly look: string }>> = {
  done: { icon: 'check', says: 'Done:', look: 'text-muted' },
  running: { icon: 'chevron', says: 'Now:', look: 'text-accent' },
  failed: { icon: 'close', says: 'Not done:', look: 'text-warn' },
}

/** The lines of the user's list that went to the agent. Those that wait come below it. */
const Begun = ({ begun, of }: ListNow) => {
  const newest = useRef<HTMLLIElement>(null)
  // What is on now and what comes next, not the start of a long list.
  useLayoutEffect(() => {
    const box = newest.current?.parentElement
    const count = box?.firstElementChild
    if (newest.current && count) box.scrollTop = newest.current.offsetTop - count.clientHeight
  }, [begun.length])
  return (
    <>
      <li className="sticky top-0 bg-bg px-3 py-1.5 text-muted tabular-nums">
        {begun.filter(({ mark }) => mark === 'done').length} of {of} done
      </li>
      {begun.map(({ line, mark }, at) => (
        <li
          key={at}
          ref={at === begun.length - 1 ? newest : undefined}
          aria-current={mark === 'running'}
          className={`flex items-center gap-2 border-t border-line px-3 py-1.5 ${MARKS[mark].look}`}
        >
          <Icon name={MARKS[mark].icon} />
          <span className="sr-only">{MARKS[mark].says}</span>
          <span className="flex-1 truncate" title={line}>
            {line}
          </span>
        </li>
      ))}
    </>
  )
}

/** What goes to the agent next, and how far a list is. Waits for the user when the agent isn't working. */
export const QueuedMessages = (props: {
  readonly queue: ReadonlyArray<QueuedMessage>
  readonly list: ListNow | null
  readonly handed: ReadonlyArray<QueuedId>
  readonly waiting: boolean
  readonly forCheck: boolean
  readonly onEdit: (message: QueuedMessage) => void
  readonly onDelete: (message: QueuedMessage) => void
  readonly onSend: () => void
}) => (
  <ul
    data-keep
    data-asks
    aria-label="Queue"
    className="relative mb-2 max-h-40 overflow-y-auto rounded-lg border border-line text-xs"
  >
    {props.list && <Begun {...props.list} />}
    {props.queue.map((message) => (
      <li
        key={message.id}
        className="flex items-center gap-1 py-0.5 pr-1 pl-3 not-first:border-t not-first:border-line"
      >
        {message.list && <span className="w-4 shrink-0" />}
        {message.at !== undefined && <Moment {...message} at={message.at} />}
        <span className="flex-1 truncate" title={message.text}>
          {(message.ran && lineInstead(message, 'completed')) ?? message.list?.line ?? message.text}
        </span>
        {message.images.length > 0 && (
          <span className="flex items-center gap-1 text-muted">
            <Icon name="image" />
            {message.images.length}
          </span>
        )}
        {props.forCheck && message === besideSignIn(props.queue)[0] && (
          <span className="shrink-0 text-muted" title="Goes by itself once the check has passed">
            After the check
          </span>
        )}
        {props.waiting && message === firstToSend(props.queue) && (
          <button type="button" className="rounded px-2 py-1 text-accent hover:bg-panel" onClick={once(props.onSend)}>
            Send<span className="sr-only"> queued</span>
          </button>
        )}
        {props.handed.includes(message.id) ? (
          <span
            className="shrink-0 px-2 py-1 text-muted"
            title="The agent has this message, and reads it once the step it is at is done. Stop to change it"
          >
            Read after this step
          </span>
        ) : (
          <>
            {!message.ran && (
              <IconButton icon="pencil" label="Edit queued" onClick={once(() => props.onEdit(message))} />
            )}
            <IconButton icon="trash" label="Delete queued" onClick={() => props.onDelete(message)} />
          </>
        )}
      </li>
    ))}
  </ul>
)
