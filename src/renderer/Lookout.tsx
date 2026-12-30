import { useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { useState } from 'react'
import type { Thread } from '../shared/domain.ts'
import { leftText, paceText } from '../shared/lookout.ts'
import { dayMomentOf } from './amounts.ts'
import { lookoutsAtom } from './backend.ts'
import { useCall } from './call.ts'
import { Icon, IconButton } from './Icon.tsx'

/** What the app keeps an eye on for a chat, above its message box. */
export const LookoutLine = ({ active, thread }: { readonly active: boolean; readonly thread: Thread }) => {
  const { archived, id: threadId } = thread
  const all = useAtomValue(lookoutsAtom)
  const call = useCall()
  const [open, setOpen] = useState(false)
  const [looking, setLooking] = useState(false)
  const lookout = AsyncResult.isSuccess(all) ? all.value.find((one) => one.threadId === threadId) : undefined
  if (!lookout) return null
  const { gone, next, pace, rows, seenAt, title, trouble } = lookout
  const often = paceText(pace)
  const lookNow = async () => {
    setLooking(true)
    await call((client) => client('LookNow', { threadId }))
    setLooking(false)
  }
  return (
    <section aria-label="Keeps an eye on" className="mx-auto w-full max-w-3xl pr-[25px] pb-2 pl-5 text-xs text-muted">
      <div className="flex items-center gap-1">
        <button
          type="button"
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-center gap-1 rounded text-left hover:text-text"
          onClick={() => setOpen(!open)}
        >
          <Icon name="chevron" className={`transition-transform ${open ? 'rotate-90' : ''}`} />
          <span className="min-w-0 truncate px-1 text-text" title={title}>
            {title}
          </span>
          <span className="shrink-0">
            {leftText(lookout)}, {dayMomentOf(seenAt)}
          </span>
          {trouble !== null && (
            <span className="shrink-0 pl-1 text-warn" title={trouble}>
              couldn’t look since
            </span>
          )}
        </button>
        <IconButton
          icon="refresh"
          label="Look now"
          pending={looking}
          disabled={active || archived}
          onClick={() => void lookNow()}
        />
        <IconButton
          icon="trash"
          label="Stop keeping an eye on it"
          onClick={() => void call((client) => client('DeleteLookout', { threadId }))}
        />
      </div>
      {open && (
        <div className="max-h-48 space-y-1 overflow-y-auto pl-5.5">
          {trouble !== null && <p className="wrap-anywhere text-warn">Couldn’t look: {trouble}</p>}
          {rows.length + gone.length > 0 && (
            <ul className="grid grid-cols-[fit-content(50%)_1fr] gap-x-3">
              {rows.map(({ details, name }) => (
                <li key={name} className="contents">
                  <span className="truncate text-text" title={name}>
                    {name}
                  </span>
                  <span className="min-w-0 truncate" title={details}>
                    {details}
                  </span>
                </li>
              ))}
              {gone.map(({ name, seenAt }) => (
                <li key={name} className="contents">
                  <span className="truncate" title={name}>
                    {name}
                  </span>
                  <span className="min-w-0 truncate">not seen since {dayMomentOf(seenAt)}</span>
                </li>
              ))}
            </ul>
          )}
          <p>
            {next === null
              ? 'No longer looks by itself.'
              : `Looks ${often ? `${often}, next` : 'again'} ${dayMomentOf(next)}.`}
          </p>
        </div>
      )}
    </section>
  )
}
