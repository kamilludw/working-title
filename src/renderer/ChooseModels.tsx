import { RegistryContext, useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { useContext, useLayoutEffect, useRef, useState } from 'react'
import type { Account, Settings, Thread } from '../shared/domain.ts'
import { MOST_COMPARED, type Rival } from '../shared/rpc/start.ts'
import { ModelChoice } from './AgentPicker.tsx'
import { catalogsAtom, workspaceAtom } from './backend.ts'
import { isFinishKey } from './finishKey.ts'
import { Icon, IconButton } from './Icon.tsx'
import { otherAgent } from './secondOpinion.ts'
import { resolve } from './settings.ts'
import { rivalsAtom } from './startAtoms.ts'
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
  settings: { ...settings, speed: null, ultracode: null },
})

/** Asks which models answer, beside the chat's own. */
export const ChooseModels = (props: {
  readonly thread: Thread
  readonly accounts: ReadonlyArray<Account>
  /** Changes the chat's own. */
  readonly onConfigure: (account: Account, settings: Settings) => void
  readonly onChoose: (others: readonly [Rival, ...ReadonlyArray<Rival>]) => void
  readonly onClose: () => void
}) => {
  const { accounts, thread } = props
  const { close, dialog } = useModal(props.onClose)
  const registry = useContext(RegistryContext)
  const add = useRef<HTMLButtonElement>(null)
  const go = useRef<HTMLButtonElement>(null)
  // Enter goes on with what is chosen.
  useLayoutEffect(() => go.current?.focus(), [])
  const next = useRef(0)
  const withKey = (rival: Rival) => ({ key: next.current++, rival })
  const last = useLastRivals(thread)
  const [rows, setRows] = useState(() => last.map(withKey))
  const providerOf = (rival: Rival) => accounts.find(({ id }) => id === rival.accountId)?.provider ?? thread.provider
  const submit = () => {
    const [first, ...rest] = rows.map(({ rival }) => rival)
    if (!first) return
    registry.set(rivalsAtom, [first, ...rest])
    close()
    props.onChoose([first, ...rest])
  }
  const ROW = 'flex min-h-9 items-center gap-x-4 px-3 text-xs text-muted'
  return (
    <dialog
      {...dialog}
      aria-label="Compare models"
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
        <h2 className="font-semibold">Compare models</h2>
        <ul aria-label="Models" className="divide-y divide-line rounded-lg border border-line bg-bg">
          <li className={ROW}>
            <ModelChoice agent={thread} accounts={accounts} disabled={false} onChange={props.onConfigure} />
            <span className="ml-auto">This chat</span>
          </li>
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
          <button
            ref={add}
            type="button"
            // Stays, or removing one could not give it the focus.
            aria-disabled={rows.length + 1 >= MOST_COMPARED}
            className="flex items-center gap-1.5 rounded px-1 py-1 text-xs text-muted hover:text-text aria-disabled:opacity-40"
            onClick={() => {
              const model = rows.at(-1)?.rival
              if (model && rows.length + 1 < MOST_COMPARED) setRows([...rows, withKey(model)])
            }}
          >
            <Icon name="plus" />
            Add model
          </button>
          <button
            ref={go}
            type="submit"
            className="ml-auto rounded-lg bg-accent px-4 py-1.5 text-bg"
            title="Send to all of them (⌘⏎)"
          >
            Compare
          </button>
        </div>
        <p className="text-xs text-muted">Each answer counts towards its plan.</p>
      </form>
    </dialog>
  )
}
