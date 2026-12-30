import { useAtomSet, useAtomValue } from '@effect/atom-react'
import { Effect } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { type FormEvent, useState } from 'react'
import { type Account, accountLabel, type ProjectId } from '../shared/domain.ts'
import { nextRun, type Schedule, type When } from '../shared/schedule.ts'
import { About } from './About.tsx'
import { dayMomentOf, localTime } from './amounts.ts'
import { catalogsAtom, schedulesAtom } from './backend.ts'
import { useCall } from './call.ts'
import { submitOnKey } from './finishKey.ts'
import { useEditing, useFormDraft, useIsAdding } from './formDraft.ts'
import { IconButton } from './Icon.tsx'
import { usable } from './modelLists.ts'
import { holds } from './projectRows.ts'
import { Switch } from './Switch.tsx'
import { openedAtom } from './ui.ts'

const FIELD = 'rounded border border-line bg-panel px-2 py-1'
/** The week starts on Monday. */
const DAYS = [1, 2, 3, 4, 5, 6, 0] as const
type Day = (typeof DAYS)[number]
/** Any week will do. 1 November 2026 is a Sunday. */
const dayName = (day: Day) => new Date(2026, 10, 1 + day).toLocaleDateString('en-GB', { weekday: 'short' })

type Draft = Omit<Schedule, 'id' | 'since'> & { readonly id: Schedule['id'] | null }

const ScheduleForm = (props: {
  readonly schedule: Draft
  readonly accounts: ReadonlyArray<Account>
  readonly onSave: (schedule: Draft) => Promise<boolean>
  readonly onClose: () => void
}) => {
  const { schedule } = props
  // From before Claude could finish by itself. That takes a choice of the user's.
  const stops = schedule.permission === 'edit' && !schedule.finishes
  const { finish, form, kept } = useFormDraft(`schedule/${schedule.projectId}/${schedule.id ?? 'new'}`)
  const close = () => {
    finish()
    props.onClose()
  }
  const [once, setOnce] = useState(kept ? kept.repeat === 'once' : schedule.when._tag === 'Once')
  const catalogs = useAtomValue(catalogsAtom(schedule.projectId))
  const account = props.accounts.find(({ id }) => id === kept?.account)?.id ?? schedule.account
  const [days, setDays] = useState<ReadonlyArray<Day>>(() => {
    if (kept) return DAYS.filter((day) => kept.days?.includes(String(day)))
    return schedule.when._tag === 'Weekly' ? schedule.when.days : [1, 2, 3, 4, 5]
  })
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const of = (name: string) => String(fields.get(name))
    const account = props.accounts.find(({ id }) => id === of('account'))
    const [first, ...others] = days
    const when: When | null = once
      ? { _tag: 'Once', at: of('at') }
      : first === undefined
        ? null
        : { _tag: 'Weekly', days: [first, ...others], time: of('time') }
    if (!account || !when) return
    const permission = of('permission') === 'ask' ? 'ask' : 'edit'
    const saved = {
      ...schedule,
      name: of('name'),
      message: of('message'),
      account: account.id,
      permission,
      finishes: of('permission') === 'edit',
      when,
    } as const
    // Whoever changes it wants it to run.
    if (await props.onSave({ ...saved, on: true })) close()
  }
  return (
    <form ref={form} className="space-y-2 py-2" onSubmit={submit} onKeyDown={submitOnKey}>
      <input type="hidden" name="days" value={days.join('')} />
      <input
        // biome-ignore lint/a11y/noAutofocus: the user just asked for this form.
        autoFocus={kept === null}
        required
        name="name"
        aria-label="Name"
        placeholder="Name"
        defaultValue={kept?.name ?? schedule.name}
        className={`${FIELD} w-full`}
      />
      <textarea
        required
        name="message"
        aria-label="First message"
        placeholder="First message"
        defaultValue={kept?.message ?? schedule.message}
        className={`${FIELD} field-sizing-content min-h-16 w-full resize-none`}
      />
      <div className="flex flex-wrap items-center gap-2">
        <select
          name="repeat"
          aria-label="Repeat"
          className={FIELD}
          value={once ? 'once' : 'weekly'}
          onChange={({ target }) => setOnce(target.value === 'once')}
        >
          <option value="weekly">Every</option>
          <option value="once">Once, on</option>
        </select>
        {once ? (
          <input
            required
            type="datetime-local"
            name="at"
            aria-label="Date and time"
            defaultValue={
              kept?.at ?? (schedule.when._tag === 'Once' ? schedule.when.at : localTime(Date.now() + 24 * 3_600_000))
            }
            className={FIELD}
          />
        ) : (
          <>
            {DAYS.map((day) => (
              <button
                key={day}
                type="button"
                aria-pressed={days.includes(day)}
                className="rounded border border-line px-1.5 py-0.5 text-xs text-muted aria-pressed:bg-line aria-pressed:text-text"
                onClick={() => setDays(days.includes(day) ? days.filter((other) => other !== day) : [...days, day])}
              >
                {dayName(day)}
              </button>
            ))}
            <input
              required
              type="time"
              name="time"
              aria-label="Time"
              defaultValue={kept?.time ?? (schedule.when._tag === 'Weekly' ? schedule.when.time : '09:30')}
              className={FIELD}
            />
          </>
        )}
        <select name="account" aria-label="Agent" defaultValue={account} className={FIELD}>
          {usable(props.accounts, catalogs, account).map((account) => (
            <option key={account.id} value={account.id}>
              {accountLabel(account, props.accounts)}
            </option>
          ))}
        </select>
        <select
          name="permission"
          aria-label="Permission"
          defaultValue={kept?.permission ?? (stops ? 'stops' : schedule.permission)}
          className={FIELD}
        >
          <option value="ask">Ask first</option>
          <option value="edit">Edit files</option>
          {stops && <option value="stops">Edit files, stop to ask</option>}
        </select>
      </div>
      <About>
        Starts a new chat with this message, and the model of your latest chat if that has the same agent, or else the
        agent’s default. Ask first waits before any change. With Edit files, the agent works to the end without you:
        Codex runs commands in the project, and Claude decides about them itself, with changes to a git project in a
        worktree of its own. What Claude would push, merge, publish or delete elsewhere waits for you.
      </About>
      <div className="flex gap-2">
        <button
          type="submit"
          disabled={!once && days.length === 0}
          className="rounded border border-line px-2 py-0.5 hover:bg-panel disabled:opacity-50"
        >
          Save
        </button>
        <button type="button" className="px-1 text-muted hover:text-text" onClick={close}>
          Cancel
        </button>
      </div>
    </form>
  )
}

const listOf = (projectId: ProjectId) => `schedule/${projectId}`
/** Also a new one that is being written. */
export const useHasSchedules = (projectId: ProjectId) => {
  const found = holds(useAtomValue(schedulesAtom), (all) => all.some((it) => it.projectId === projectId))
  return useIsAdding(listOf(projectId)) || found
}
/** Chats that start by themselves in a project. */
export const Schedules = (props: { readonly projectId: ProjectId; readonly accounts: ReadonlyArray<Account> }) => {
  const { accounts, projectId } = props
  const result = useAtomValue(schedulesAtom)
  const call = useCall()
  const open = useAtomSet(openedAtom)
  const schedules = AsyncResult.getOrElse(result, () => []).filter((schedule) => schedule.projectId === projectId)
  const [editing, setEditing] = useEditing(
    listOf(projectId),
    schedules.map(({ id }) => id),
  )
  const save = ({ id, ...schedule }: Draft) => call((client) => client('SaveSchedule', { id, ...schedule }))
  const [account] = accounts.filter(({ provider }) => provider === 'claude')
  const form = (schedule: Draft) => (
    <ScheduleForm schedule={schedule} accounts={accounts} onSave={save} onClose={() => setEditing(null)} />
  )
  return (
    <div data-keep>
      <ul>
        {schedules.map(({ since, ...schedule }) => {
          const { id, name } = schedule
          if (editing === id) return <li key={id}>{form(schedule)}</li>
          const next = schedule.on ? nextRun(schedule.when, since) : null
          return (
            <li key={id} className="flex items-center gap-1">
              <span className="truncate">{name}</span>
              <span className="min-w-0 flex-1 truncate px-1 text-muted">
                {next === null ? 'Off' : dayMomentOf(next)}
              </span>
              <Switch
                label=""
                title={`Run ${name}`}
                checked={schedule.on}
                disabled={false}
                onChange={(on) => void save({ ...schedule, on })}
              />
              <IconButton
                icon="play"
                label={`Run ${name} now`}
                onClick={() =>
                  void call((client) =>
                    client('RunSchedule', { id }).pipe(Effect.tap((thread) => Effect.sync(() => open(thread)))),
                  )
                }
              />
              <IconButton icon="pencil" label={`Change ${name}`} onClick={() => setEditing(id)} />
              <IconButton
                icon="trash"
                label={`Delete ${name}`}
                onClick={async () => {
                  if (await window.bridge.confirmDeleteForGood('schedule', name))
                    await call((client) => client('DeleteSchedule', { id }))
                }}
              />
            </li>
          )
        })}
      </ul>
      {editing === 'new' && account
        ? form({
            id: null,
            projectId,
            name: '',
            message: '',
            account: account.id,
            permission: 'edit',
            finishes: true,
            when: { _tag: 'Weekly', days: [1, 2, 3, 4, 5], time: '09:30' },
            on: true,
          })
        : editing === null && (
            <button
              type="button"
              data-otherwise
              className="rounded border border-line px-2 py-0.5 hover:bg-panel"
              onClick={() => setEditing('new')}
            >
              Add schedule
            </button>
          )}
    </div>
  )
}
