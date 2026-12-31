import { useAtomRefresh, useAtomSet, useAtomValue } from '@effect/atom-react'
import { Effect } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import { useState } from 'react'
import {
  type Account,
  accountLabel,
  type Obstacle,
  type Settings,
  type Thread,
  UNSET,
  withoutExtras,
} from '../shared/domain.ts'
import { continuesAt, FEW_HOURS, limitReached, resumesAt, waitsOf } from '../shared/limits.ts'
import { BUSY, limitText, momentOf, OFFLINE, savedText, signedOutText } from '../shared/obstacleText.ts'
import type { UsedReset } from '../shared/rpc/usage.ts'
import { preferencesAtom, savedResetsAtom, statusAtom, usageAtom, workspaceAtom } from './backend.ts'
import { useCall } from './call.ts'
import { nowAtom } from './now.ts'
import { once } from './once.ts'
import { OwnSignIn } from './Settings.tsx'
import { SignInEnd } from './SignInEnd.tsx'
import { settingsAtom } from './ui.ts'
import { useIsOver } from './useIsOver.ts'

const BUTTON = 'rounded border border-line px-3 py-1 hover:bg-panel'

/** Nothing for an account that couldn't go on either. */
const SwitchButton = (props: { readonly account: Account; readonly label: string; readonly onClick: () => void }) => {
  const status = useAtomValue(statusAtom(props.account.id))
  const usage = useAtomValue(usageAtom(props.account.id))
  const now = useAtomValue(nowAtom)
  const isSignedIn = AsyncResult.isSuccess(status) && status.value._tag === 'SignedIn'
  const isUsedUp = AsyncResult.isSuccess(usage) && limitReached(usage.value, now)?.model === null
  if (!isSignedIn || isUsedUp) return null
  return (
    <button type="button" title="Gets the messages above too" className={BUTTON} onClick={props.onClick}>
      Continue with {props.label}
    </button>
  )
}

/** Goes on in the same chat, now or once its limit is over. Nothing if nobody knows when that is. */
export const GoOnButton = (props: {
  readonly obstacle: Obstacle
  readonly thread: Pick<Thread, 'queue' | 'title'>
  /** Among other chats, where its name has to say which. */
  readonly inRow?: { readonly className: string; readonly tabIndex: number }
  readonly onGoOn: () => void
  readonly onWait: () => void
  /** Takes that back. Not in the chat itself, where the queue has a bin for it. */
  readonly onStay?: () => void
}) => {
  const { inRow, obstacle, onGoOn, onStay, onWait, thread } = props
  const at = obstacle._tag === 'Limit' && obstacle.resetsAt !== null ? continuesAt(obstacle.resetsAt) : null
  const isOver = useIsOver(at)
  const button = (label: string, onClick: () => void) => (
    <button
      type="button"
      className={BUTTON}
      {...(inRow && { ...inRow, 'aria-label': `${label}: ${thread.title}` })}
      onClick={once(onClick)}
    >
      {label}
    </button>
  )
  if (obstacle._tag === 'CutOff') return button(obstacle.unsent ? 'Try again' : 'Go on', onGoOn)
  if (obstacle._tag === 'SignedOut') return button('Go on', onGoOn)
  if (obstacle._tag === 'Busy' || obstacle._tag === 'Offline') return button('Try again', onGoOn)
  if (at === null) return null
  if (isOver) return button('Continue', onGoOn)
  if (resumesAt(thread) !== undefined) return onStay ? button('Don’t go on', onStay) : null
  return button(`Continue at ${momentOf(at)}`, onWait)
}

const OwnSignInAgain = ({ id }: Pick<Account, 'id'>) => {
  const status = useAtomValue(statusAtom(id))
  const command = AsyncResult.isSuccess(status) ? status.value.command : null
  return command ? <OwnSignIn command={command} /> : null
}

const RESULTS: Record<Exclude<UsedReset, 'goesOn'>, string> = {
  nothingToReset: 'Codex found nothing to reset, so the saved one is still there.',
  noCredit: 'There is no saved reset left.',
  noEffect: 'The reset was used, but the limit is still reached.',
  usedBefore: 'An earlier try had used that reset, but the limit is still reached.',
}
const noResetsAtom = Atom.make(AsyncResult.success(null))

/** A reset that the user has kept for a limit like this one. Nothing uses it but they. */
const useSavedReset = ({ account, id: threadId, provider }: Thread, isStopped: boolean) => {
  const atom = isStopped && provider === 'codex' ? savedResetsAtom(account) : noResetsAtom
  const answer = useAtomValue(atom)
  const refresh = useAtomRefresh(atom)
  const call = useCall()
  const [result, setResult] = useState<string | null>(null)
  const [isBusy, setBusy] = useState(false)
  const saved = AsyncResult.isSuccess(answer) ? answer.value : null
  const use = async () => {
    if (!(await window.bridge.confirmReset())) return
    setBusy(true)
    setResult(null)
    await call((client) =>
      Effect.tap(client('UseSavedReset', { threadId }), (used) =>
        Effect.sync(() => setResult(used === 'goesOn' ? null : RESULTS[used])),
      ),
    )
    setBusy(false)
    refresh()
  }
  return { text: [result, saved && savedText(saved)].filter(Boolean).join(' '), use: saved && use, isBusy }
}

/** Why the last turn stopped, and the ways to go on. */
export const ObstacleCard = (props: {
  readonly obstacle: Obstacle
  /** The agent's own words for it, when the transcript leaves them out. */
  readonly reason: string | undefined
  readonly thread: Thread
  readonly accounts: ReadonlyArray<Account>
  /** Keep going sends it on, and says when. */
  readonly goesOn: boolean
  readonly onGoOn: () => void
  readonly onWait: () => void
  readonly onSwitch: (account: Account, settings: Settings) => void
}) => {
  const { accounts, obstacle, reason, thread } = props
  const workspace = useAtomValue(workspaceAtom)
  const setSettings = useAtomSet(settingsAtom)
  const resetsAt = obstacle._tag === 'Limit' ? obstacle.resetsAt : null
  const isOver = useIsOver(resetsAt === null ? null : continuesAt(resetsAt))
  const preferences = useAtomValue(preferencesAtom)
  const isSoon = useIsOver(resetsAt === null ? null : resetsAt - FEW_HOURS)
  const waits = AsyncResult.isSuccess(preferences) ? waitsOf(preferences.value.limits) : 'off'
  // Whether it goes on by itself was decided when the limit stopped it, so neither time nor another choice changes that.
  const waitsForUser =
    resetsAt !== null && !isOver && resumesAt(thread) === undefined && waits !== 'off' && !props.goesOn
  const reset = useSavedReset(thread, obstacle._tag === 'Limit' && !isOver)
  const goOn = <GoOnButton obstacle={obstacle} thread={thread} onGoOn={props.onGoOn} onWait={props.onWait} />
  if (obstacle._tag === 'CutOff') return goOn
  if (obstacle._tag === 'Busy' || obstacle._tag === 'Offline')
    return (
      <section aria-label="Temporary problem" className="flex flex-wrap items-center gap-2">
        <span className="mr-2 text-muted" title={reason}>
          {obstacle._tag === 'Busy' ? BUSY : OFFLINE}
        </span>
        {goOn}
      </section>
    )

  /** The same model for the same agent. Another one gets what it had in its newest chat, without what costs extra. */
  const settingsFor = ({ id, provider }: Account): Settings => {
    if (provider === thread.provider) return thread.settings
    const threads = AsyncResult.isSuccess(workspace) ? workspace.value.threads : []
    const latest = threads.find(({ account }) => account === id)?.settings ?? UNSET
    return withoutExtras(latest)
  }
  const others = accounts
    .filter(({ id, provider }) => id !== thread.account && provider !== 'local')
    // The same agent first.
    .toSorted((a, b) => Number(b.provider === thread.provider) - Number(a.provider === thread.provider))
  const isSignedOut = obstacle._tag === 'SignedOut'
  const signIn = isSignedOut ? accounts.find(({ id }) => id === thread.account)?.kind : null
  return (
    <section aria-label={isSignedOut ? 'Signed out' : 'Plan limit'} className="space-y-2">
      <p className="text-muted" title={reason}>
        {isSignedOut
          ? signedOutText(thread.provider)
          : limitText(obstacle, isOver, isOver ? undefined : resumesAt(thread))}
        {waitsForUser && (
          <span className="block">
            {waits === 'hours' && !isSoon
              ? 'That is more than 12 hours away, so this chat waits for you.'
              : 'This chat waits for you.'}
          </span>
        )}
        {reset.text && (
          <span className="block" role="status">
            {reset.text}
          </span>
        )}
      </p>
      {resetsAt !== null && !isOver && thread.provider === 'claude' && (
        <SignInEnd account={thread.account} at={continuesAt(resetsAt)} />
      )}
      {signIn === 'own' && <OwnSignInAgain id={thread.account} />}
      <div className="flex flex-wrap gap-2">
        {signIn === 'added' && (
          <button type="button" className={BUTTON} onClick={() => setSettings(thread.provider)}>
            Sign in
          </button>
        )}
        {reset.use && (
          <button type="button" className={BUTTON} disabled={reset.isBusy} onClick={once(reset.use)}>
            Use the saved reset
          </button>
        )}
        {/* The queue has a button of its own. */}
        {!(isOver && resumesAt(thread) !== undefined) && goOn}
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
