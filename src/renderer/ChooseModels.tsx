import { RegistryContext, useAtomValue } from '@effect/atom-react'
import { Effect } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { useContext, useLayoutEffect, useRef, useState } from 'react'
import {
  type Account,
  type Message,
  type Settings,
  type Thread,
  type ThreadId,
  withoutExtras,
} from '../shared/domain.ts'
import { MOST_COMPARED, type Rival } from '../shared/rpc/start.ts'
import { otherAgent } from '../shared/secondOpinion.ts'
import { ModelChoice } from './AgentPicker.tsx'
import { type Call, catalogsAtom, workspaceAtom } from './backend.ts'
import { isFinishKey } from './finishKey.ts'
import { Icon, IconButton } from './Icon.tsx'
import { nextRival } from './nextRival.ts'
import { resolve } from './settings.ts'
import { comparedAtom, rivalsAtom } from './startAtoms.ts'
import { openedAtom } from './ui.ts'
import { useModal } from './useModal.ts'

/** The models that were chosen last, as far as they are still offered, or else the other agent. */
const useLastRivals = (thread: Thread): ReadonlyArray<Rival> => {
  const last = useAtomValue(rivalsAtom)
  const catalogs = useAtomValue(catalogsAtom(thread.projectId))
  const workspace = useAtomValue(workspaceAtom)
  const known = last.filter(({ accountId, settings }) => {
    const catalog = catalogs.get(accountId)
    if (!AsyncResult.isSuccess(workspace) || !catalog) return false
    const provider = workspace.value.accounts.find(({ id }) => id === accountId)?.provider
    // One whose list has yet to come may still be offered.
    return (
      provider !== undefined &&
      !(AsyncResult.isSuccess(catalog) && resolve(catalog.value, settings, provider).gone.model)
    )
  })
  if (known.length > 0) return known.slice(0, MOST_COMPARED - 1)
  const other = AsyncResult.isSuccess(workspace) ? otherAgent(workspace.value, thread.provider) : null
  return [other ? { accountId: other.account.id, settings: other.settings } : rivalOf(thread)]
}
const rivalOf = ({ account, settings }: Pick<Thread, 'account' | 'settings'>): Rival => ({
  accountId: account,
  settings: withoutExtras(settings),
})

/** Sends a message to the models that were chosen, or only makes the forks, and shows them. */
export const useCompare = () => {
  const registry = useContext(RegistryContext)
  return (request: {
    readonly threadId: ThreadId
    readonly others: Rivals
    readonly message: Message | null
    readonly alone: boolean
  }): Call =>
    (client) =>
      client('Compare', request).pipe(
        Effect.tap((id) =>
          Effect.sync(() => {
            registry.set(openedAtom, id)
            registry.set(comparedAtom, request.others.length + (request.alone ? 0 : 1) > 1 ? id : null)
          }),
        ),
      )
}

type Rivals = readonly [Rival, ...ReadonlyArray<Rival>]
/** `new`: nothing was said yet. `talk`: the others are forks. `fork`: only one is made, without a message. */
type Kind = 'new' | 'talk' | 'fork'

const TITLES: Record<Kind, string> = {
  new: 'Compare models',
  talk: 'Compare models',
  fork: 'Fork with another model',
}
const EXPLAINED: Record<Kind, string> = {
  new: 'Each answer counts towards its plan.',
  talk: 'Others go on in a copy of this chat. Each answer counts towards its plan.',
  fork: 'It goes on in a copy of this chat, which you can merge back.',
}

/** Asks which models answer, beside the chat's own. */
export const ChooseModels = (props: {
  readonly thread: Thread
  readonly accounts: ReadonlyArray<Account>
  readonly kind: Kind
  /** Changes the chat's own. */
  readonly onConfigure: (account: Account, settings: Settings) => void
  /** `alone`: the chat itself doesn't answer. */
  readonly onChoose: (others: Rivals, alone: boolean) => void
  readonly onClose: () => void
}) => {
  const { accounts, kind, thread } = props
  const { close, dialog } = useModal(props.onClose)
  const registry = useContext(RegistryContext)
  const add = useRef<HTMLButtonElement>(null)
  const go = useRef<HTMLButtonElement>(null)
  // Enter goes on with what is chosen.
  useLayoutEffect(() => go.current?.focus(), [])
  const next = useRef(0)
  const withKey = (rival: Rival) => ({ key: next.current++, rival })
  const last = useLastRivals(thread)
  const catalogs = useAtomValue(catalogsAtom(thread.projectId))
  const [rows, setRows] = useState(() => last.slice(0, kind === 'fork' ? 1 : undefined).map(withKey))
  const [alone, setAlone] = useState(kind === 'fork')
  const isFull = rows.length + (alone ? 0 : 1) >= MOST_COMPARED
  const providerOf = (rival: Rival) => accounts.find(({ id }) => id === rival.accountId)?.provider ?? thread.provider
  const submit = () => {
    const [first, ...rest] = rows.map(({ rival }) => rival)
    if (!first) return
    const next = [first, ...(kind === 'fork' ? last.slice(1) : rest)]
    registry.set(
      rivalsAtom,
      next.map((rival) => ({ ...rival, settings: withoutExtras(rival.settings) })),
    )
    close()
    props.onChoose([first, ...rest], alone)
  }
  const ROW = 'flex min-h-9 items-center gap-x-4 px-3 text-xs text-muted'
  return (
    <dialog
      {...dialog}
      aria-label={TITLES[kind]}
      className="mx-auto mt-[12vh] w-[min(28rem,90vw)] rounded-xl border border-line bg-panel p-0 text-text shadow-2xl backdrop:bg-black/20"
    >
      <form
        className="space-y-3 p-4"
        onSubmit={(event) => {
          event.preventDefault()
          submit()
        }}
        onKeyDown={(event) => {
          // An open menu has keys of its own.
          if (!isFinishKey(event) || event.repeat || (event.target as Element).closest('[role=menu]')) return
          event.preventDefault()
          submit()
        }}
      >
        <h2 className="font-semibold">{TITLES[kind]}</h2>
        <ul aria-label="Models" className="divide-y divide-line rounded-lg border border-line bg-bg">
          {!alone && (
            <li className={ROW}>
              <ModelChoice agent={thread} accounts={accounts} disabled={false} onChange={props.onConfigure} />
              <span className="ml-auto">This chat</span>
              {kind === 'talk' && (
                <IconButton
                  icon="trash"
                  label="Leave this chat out"
                  onClick={() => {
                    setAlone(true)
                    add.current?.focus()
                  }}
                />
              )}
            </li>
          )}
          {rows.map(({ key, rival }) => (
            <li key={key} className={ROW}>
              <ModelChoice
                agent={{
                  account: rival.accountId,
                  settings: rival.settings,
                  projectId: thread.projectId,
                  provider: providerOf(rival),
                }}
                accounts={accounts}
                disabled={false}
                onChange={(account, settings) =>
                  setRows((rows) =>
                    rows.map((row) => (row.key === key ? { key, rival: { accountId: account.id, settings } } : row)),
                  )
                }
              />
              {rows.length > 1 && (
                <IconButton
                  icon="trash"
                  label="Remove this model"
                  className="ml-auto"
                  onClick={() => {
                    setRows(rows.filter((row) => row.key !== key))
                    // It takes the focus along.
                    add.current?.focus()
                  }}
                />
              )}
            </li>
          ))}
        </ul>
        <div className="flex items-center gap-2">
          {kind !== 'fork' && (
            <button
              ref={add}
              type="button"
              // Stays, or removing one could not give it the focus.
              aria-disabled={isFull}
              className="flex items-center gap-1.5 rounded px-1 py-1 text-xs text-muted hover:text-text aria-disabled:opacity-40"
              onClick={() => {
                const all = rows.map(({ rival }) => rival)
                const model = nextRival([...all, ...(alone ? [] : [rivalOf(thread)])], accounts, catalogs) ?? all.at(-1)
                if (model && !isFull) setRows([...rows, withKey(model)])
              }}
            >
              <Icon name="plus" />
              Add model
            </button>
          )}
          <button
            ref={go}
            type="submit"
            className="ml-auto rounded-lg bg-accent px-4 py-1.5 text-bg"
            title={kind === 'fork' ? 'Make the copy (⌘⏎)' : 'Send to all of them (⌘⏎)'}
          >
            {alone && rows.length === 1 ? 'Fork' : 'Compare'}
          </button>
        </div>
        <p className="text-xs text-muted">{EXPLAINED[kind]}</p>
      </form>
    </dialog>
  )
}
