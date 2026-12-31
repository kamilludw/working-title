import { useAtomSet, useAtomValue } from '@effect/atom-react'
import { AsyncResult, Atom } from 'effect/reactivity'
import { type FormEvent, useState } from 'react'
import type { Thread, ThreadId } from '../shared/domain.ts'
import { goesAlone } from '../shared/followUp.ts'
import { dayMomentOf, localTime } from './amounts.ts'
import { followUpsAtom } from './backend.ts'
import { useCall } from './call.ts'
import { submitOnKey } from './finishKey.ts'
import { useFormDraft } from './formDraft.ts'
import { Icon, IconButton } from './Icon.tsx'
import { SignInEnd } from './SignInEnd.tsx'
import { useIsOver } from './useIsOver.ts'
import { useModal } from './useModal.ts'

const FIELD = 'rounded border border-line bg-bg px-2 py-1'

/** The chat that the user is asked about. */
export const followingUpAtom = Atom.make<ThreadId | null>(null).pipe(Atom.keepAlive)

const useFollowUp = (id: ThreadId) => {
  const result = useAtomValue(followUpsAtom)
  return AsyncResult.isSuccess(result) ? result.value.find(({ threadId }) => threadId === id) : undefined
}

const tomorrow = () => {
  const now = new Date()
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 9, 30).getTime()
}

export const FollowUpForm = ({ onClose, thread }: { readonly thread: Thread; readonly onClose: () => void }) => {
  const { close, dialog } = useModal(onClose)
  const call = useCall()
  // As it was when the form opened: it may be sent meanwhile.
  const [current] = useState(useFollowUp(thread.id))
  // What was typed about one that has gone isn't about the next.
  const { finish, form, kept } = useFormDraft(
    `follow-up/${thread.id}/${current ? `${current.at}/${current.text}` : 'new'}`,
  )
  const now = Date.now()
  const keptAt = kept?.at && new Date(kept.at).getTime() > now ? kept.at : null
  const [at, setAt] = useState(keptAt ?? localTime(current?.at ?? tomorrow()))
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const followUp = {
      threadId: thread.id,
      text: String(fields.get('text')),
      at: new Date(String(fields.get('at'))).getTime(),
    }
    if (!(await call((client) => client('SaveFollowUp', followUp)))) return
    finish()
    close()
  }
  return (
    <dialog
      {...dialog}
      aria-label="Follow up"
      className="mx-auto mt-[12vh] w-[min(28rem,90vw)] rounded-xl border border-line bg-panel p-0 text-text shadow-2xl backdrop:bg-black/20"
    >
      <form ref={form} className="space-y-3 p-4" onSubmit={submit} onKeyDown={submitOnKey}>
        <h2 className="truncate font-semibold">Follow up in “{thread.title}”</h2>
        <textarea
          autoFocus
          required
          name="text"
          aria-label="Message"
          placeholder="Message"
          defaultValue={kept?.text ?? current?.text ?? ''}
          className={`${FIELD} field-sizing-content max-h-[40vh] min-h-20 w-full resize-none`}
        />
        <div className="flex items-center gap-2">
          <input
            required
            type="datetime-local"
            name="at"
            aria-label="Date and time"
            min={localTime(Math.min(now, current?.at ?? now))}
            defaultValue={at}
            onChange={({ currentTarget }) => setAt(currentTarget.value)}
            className={FIELD}
          />
          <button type="submit" className="ml-auto rounded bg-accent px-3 py-1 text-bg">
            Save
          </button>
        </div>
        {thread.provider === 'claude' && <SignInEnd account={thread.account} at={new Date(at).getTime()} />}
        <p className="text-xs text-muted">
          Sent to this chat by itself, if the app runs then or within 12 hours.{' '}
          {goesAlone(thread)
            ? 'Claude then decides about commands and connectors itself. What it would push, merge, publish, delete elsewhere or send to other people waits for you.'
            : 'Never with Full access.'}
        </p>
      </form>
    </dialog>
  )
}

/** What the chat gets later, above its message box. */
export const FollowUpLine = ({ active, threadId }: { readonly active: boolean; readonly threadId: ThreadId }) => {
  const followUp = useFollowUp(threadId)
  const change = useAtomSet(followingUpAtom)
  const call = useCall()
  const isDue = useIsOver(followUp?.at ?? null)
  if (!followUp) return null
  const moment = dayMomentOf(followUp.at)
  return (
    <section
      aria-label="Follow-up"
      className="mx-auto flex w-full max-w-3xl items-center gap-1 pr-[25px] pb-2 pl-5 text-xs text-muted"
    >
      <Icon name="history" />
      <span className="shrink-0" title={moment}>
        {isDue && active ? 'when this turn ends' : moment}
      </span>
      <span className="min-w-0 flex-1 truncate px-1 text-text" title={followUp.text}>
        {followUp.text}
      </span>
      <IconButton icon="pencil" label="Change follow-up" onClick={() => change(threadId)} />
      <IconButton
        icon="trash"
        label="Delete follow-up"
        onClick={() => void call((client) => client('DeleteFollowUp', { threadId }))}
      />
    </section>
  )
}
