import { useAtomSet, useAtomValue } from '@effect/atom-react'
import { Effect } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { type FormEvent, useState } from 'react'
import { type Account, accountLabel, type ProjectId } from '../shared/domain.ts'
import { nextRun, type Schedule, type When } from '../shared/schedule.ts'
import { schedulesAtom } from './backend.ts'
import { useCall } from './call.ts'
import { IconButton } from './Icon.tsx'
import { Switch } from './Switch.tsx'
import { openedAtom } from './ui.ts'

const FIELD = 'rounded border border-line bg-panel px-2 py-1'
/** The week starts on Monday. */
const DAYS = [1, 2, 3, 4, 5, 6, 0] as const
type Day = (typeof DAYS)[number]
/** Any week will do. 1 November 2026 is a Sunday. */
const dayName = (day: Day) => new Date(2026, 10, 1 + day).toLocaleDateString(undefined, { weekday: 'short' })
const moment = new Intl.DateTimeFormat(undefined, {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
})
/** What a date field takes: local time, without a zone. */
const local = (time: number) => new Date(time - new Date(time).getTimezoneOffset() * 60_000).toISOString().slice(0, 16)

type Draft = Omit<Schedule, 'id' | 'since'> & { readonly id: Schedule['id'] | null }

const ScheduleForm = (props: {
  readonly schedule: Draft
  readonly accounts: ReadonlyArray<Account>
  readonly onSave: (schedule: Draft) => Promise<boolean>
  readonly onClose: () => void
}) => {
  const { schedule } = props
  const [once, setOnce] = useState(schedule.when._tag === 'Once')
  const [days, setDays] = useState<ReadonlyArray<Day>>(
    schedule.when._tag === 'Weekly' ? schedule.when.days : [1, 2, 3, 4, 5],
  )
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const of = (name: string) => String(form.get(name))
    const account = props.accounts.find(({ id }) => id === of('account'))
    const [first, ...others] = days
    const when: When | null = once
      ? { _tag: 'Once', at: of('at') }
      : first === undefined
        ? null
        : { _tag: 'Weekly', days: [first, ...others], time: of('time') }
    if (!account || !when) return
    const permission = of('permission') === 'edit' ? 'edit' : 'ask'
    const saved = {
      ...schedule,
      name: of('name'),
      message: of('message'),
      account: account.id,
      permission,
      when,
    } as const
    // Whoever changes it wants it to run.
    if (await props.onSave({ ...saved, on: true })) props.onClose()
  }
  return (
    <form className="space-y-2 py-2" onSubmit={submit}>
      <input
        // biome-ignore lint/a11y/noAutofocus: the user just asked for this form.
        autoFocus
        required
        name="name"
        aria-label="Name"
        placeholder="Name"
        defaultValue={schedule.name}
        className={`${FIELD} w-full`}
      />
      <textarea
        required
        name="message"
        aria-label="First message"
        placeholder="First message"
        defaultValue={schedule.message}
        className={`${FIELD} field-sizing-content min-h-16 w-full resize-none`}
      />
      <div className="flex flex-wrap items-center gap-2">
        <select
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
            defaultValue={schedule.when._tag === 'Once' ? schedule.when.at : local(Date.now() + 24 * 3_600_000)}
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
              defaultValue={schedule.when._tag === 'Weekly' ? schedule.when.time : '09:30'}
              className={FIELD}
            />
          </>
        )}
        <select name="account" aria-label="Agent" defaultValue={schedule.account} className={FIELD}>
          {props.accounts.map((account) => (
            <option key={account.id} value={account.id}>
              {accountLabel(account, props.accounts)}
            </option>
          ))}
        </select>
        <select name="permission" aria-label="Permission" defaultValue={schedule.permission} className={FIELD}>
          <option value="ask">Ask first</option>
          <option value="edit">Edit files</option>
        </select>
      </div>
      <div className="flex gap-2">
        <button
          type="submit"
          disabled={!once && days.length === 0}
          className="rounded border border-line px-2 py-0.5 hover:bg-panel disabled:opacity-50"
        >
          Save
        </button>
        <button type="button" className="px-1 text-muted hover:text-text" onClick={props.onClose}>
          Cancel
        </button>
      </div>
    </form>
  )
}

/** Chats that start by themselves in a project. */
export const Schedules = (props: { readonly projectId: ProjectId; readonly accounts: ReadonlyArray<Account> }) => {
  const { accounts, projectId } = props
  const result = useAtomValue(schedulesAtom)
  const call = useCall()
  const open = useAtomSet(openedAtom)
  const [editing, setEditing] = useState<Schedule['id'] | 'new' | null>(null)
  const schedules = AsyncResult.getOrElse(result, () => []).filter((schedule) => schedule.projectId === projectId)
  const save = ({ id, ...schedule }: Draft) => call((client) => client('SaveSchedule', { id, ...schedule }))
  const [account] = accounts.filter(({ provider }) => provider === 'claude')
  const form = (schedule: Draft) => (
    <ScheduleForm schedule={schedule} accounts={accounts} onSave={save} onClose={() => setEditing(null)} />
  )
  return (
    <>
      <ul>
        {schedules.map(({ since, ...schedule }) => {
          const { id, name } = schedule
          if (editing === id) return <li key={id}>{form(schedule)}</li>
          const next = schedule.on ? nextRun(schedule.when, since) : null
          return (
            <li key={id} className="flex items-center gap-1">
              <span className="truncate">{name}</span>
              <span className="min-w-0 flex-1 truncate px-1 text-muted">
                {next === null ? 'Off' : moment.format(next)}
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
            permission: 'ask',
            when: { _tag: 'Weekly', days: [1, 2, 3, 4, 5], time: '09:30' },
            on: true,
          })
        : editing === null && (
            <button
              type="button"
              className="rounded border border-line px-2 py-0.5 hover:bg-panel"
              onClick={() => setEditing('new')}
            >
              Add schedule
            </button>
          )}
    </>
  )
}
