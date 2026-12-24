import { useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { useEffect, useState } from 'react'
import { type Account, accountLabel, type Obstacle, type Settings, type Thread, UNSET } from '../shared/domain.ts'
import { continuesAt, limitReached } from '../shared/limits.ts'
import { limitName, momentOf } from './amounts.ts'
import { statusAtom, usageAtom, workspaceAtom } from './backend.ts'

const BUTTON = 'rounded border border-line px-3 py-1 hover:bg-panel'

/** Nothing for an account that couldn't go on either. */
const SwitchButton = (props: { readonly account: Account; readonly label: string; readonly onClick: () => void }) => {
  const status = useAtomValue(statusAtom(props.account.id))
  const usage = useAtomValue(usageAtom(props.account.id))
  const isSignedIn = AsyncResult.isSuccess(status) && status.value._tag === 'SignedIn'
  const isUsedUp = AsyncResult.isSuccess(usage) && limitReached(usage.value)?.model === null
  if (!isSignedIn || isUsedUp) return null
  return (
    <button type="button" title="Gets the messages above too" className={BUTTON} onClick={props.onClick}>
      Continue with {props.label}
    </button>
  )
}

/** Whether a moment has come. */
const useIsOver = (at: number | null) => {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (at === null || at <= now) return
    // Not one long wait: that would be late after the computer slept.
    const timer = setInterval(() => setNow(Date.now()), 5_000)
    return () => clearInterval(timer)
  }, [at, now])
  return at !== null && at <= now
}

/** Why the last turn stopped, and the ways to go on. */
export const ObstacleCard = (props: {
  readonly obstacle: Obstacle
  readonly thread: Thread
  readonly accounts: ReadonlyArray<Account>
  readonly onGoOn: () => void
  readonly onWait: () => void
  readonly onSwitch: (account: Account, settings: Settings) => void
}) => {
  const { accounts, obstacle, thread } = props
  const workspace = useAtomValue(workspaceAtom)
  const resetsAt = obstacle._tag === 'Limit' ? obstacle.resetsAt : null
  const isOver = useIsOver(resetsAt === null ? null : continuesAt(resetsAt))
  if (obstacle._tag === 'Busy')
    return (
      <section aria-label="Temporary problem" className="flex flex-wrap items-center gap-2">
        <span className="mr-2 text-muted">A temporary problem with the agent’s service, or the way to it.</span>
        <button type="button" className={BUTTON} onClick={props.onGoOn}>
          Try again
        </button>
      </section>
    )

  /** The same model for the same agent. Another one gets what it had in its newest chat, without what costs extra. */
  const settingsFor = ({ id, provider }: Account): Settings => {
    if (provider === thread.provider) return thread.settings
    const threads = AsyncResult.isSuccess(workspace) ? workspace.value.threads : []
    const latest = threads.find(({ account }) => account === id)?.settings ?? UNSET
    return { ...latest, speed: null, ultracode: null }
  }
  const others = accounts
    .filter(({ id, provider }) => id !== thread.account && provider !== 'local')
    // The same agent first.
    .toSorted((a, b) => Number(b.provider === thread.provider) - Number(a.provider === thread.provider))
  const isWaiting = thread.queue.some(({ at }) => at !== undefined)
  return (
    <section aria-label="Plan limit" className="space-y-2">
      <p className="text-muted">
        Plan limit reached{obstacle.limit && ` (${limitName(obstacle.limit)})`}.
        {resetsAt !== null && ` ${isOver ? 'It was reset at' : 'Resets'} ${momentOf(resetsAt)}.`}
      </p>
      <div className="flex flex-wrap gap-2">
        {isOver && !isWaiting && (
          <button type="button" className={BUTTON} onClick={props.onGoOn}>
            Continue
          </button>
        )}
        {resetsAt !== null && !isOver && !isWaiting && (
          <button type="button" className={BUTTON} onClick={props.onWait}>
            Continue at {momentOf(continuesAt(resetsAt))}
          </button>
        )}
        {others.map((account) => (
          <SwitchButton
            key={account.id}
            account={account}
            label={accountLabel(account, accounts)}
            onClick={() => props.onSwitch(account, settingsFor(account))}
          />
        ))}
      </div>
    </section>
  )
}
