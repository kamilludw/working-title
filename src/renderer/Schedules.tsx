import { useAtomSet, useAtomValue } from '@effect/atom-react'
import { Effect } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { type FormEvent, useState } from 'react'
import { type Account, accountLabel, askedAt, type ProjectId } from '../shared/domain.ts'
import { momentOf } from '../shared/obstacleText.ts'
import { Every, type LastRun, LEAST_LEFT, leftOverText, nextRun, type Schedule, type When } from '../shared/schedule.ts'
import { About } from './About.tsx'
import { dayMomentOf, localTime } from './amounts.ts'
import { catalogsAtom, schedulesAtom, usageAtom, workspaceAtom } from './backend.ts'
import { useCall } from './call.ts'
import { submitOnKey } from './finishKey.ts'
import { useEditing, useFormDraft, useIsAdding } from './formDraft.ts'
import { IconButton } from './Icon.tsx'
import { usable } from './modelLists.ts'
import { nowAtom } from './now.ts'
import { holds } from './projectRows.ts'
import { SignInEnd } from './SignInEnd.tsx'
import { Switch } from './Switch.tsx'
import { openedAtom } from './ui.ts'

const FIELD = 'rounded border border-line bg-panel px-2 py-1'
/** The week starts on Monday. */
const DAYS = [1, 2, 3, 4, 5, 6, 0] as const
type Day = (typeof DAYS)[number]
/** Any week will do. 1 November 2026 is a Sunday. */
const dayName = (day: Day) => new Date(2026, 10, 1 + day).toLocaleDateString('en-GB', { weekday: 'short' })

type Draft = Omit<Schedule, 'id' | 'since' | 'last'> & { readonly id: Schedule['id'] | null }

const REPEATS = {
  weekly: 'Every',
  hourly: 'Every few hours',
  once: 'Once, on',
  leftOver: 'When plan is left over',
} as const
type Repeat = keyof typeof REPEATS
const REPEAT_OF = { Weekly: 'weekly', Hourly: 'hourly', Once: 'once', LeftOver: 'leftOver' } as const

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
  const [repeat, setRepeat] = useState(kept ? (kept.repeat as Repeat) : REPEAT_OF[schedule.when._tag])
  const once = repeat === 'once'
  const onDays = repeat === 'weekly' || repeat === 'hourly'
  const catalogs = useAtomValue(catalogsAtom(schedule.projectId))
  const account = props.accounts.find(({ id }) => id === kept?.account)?.id ?? schedule.account
  const [days, setDays] = useState<ReadonlyArray<Day>>(() => {
    if (kept) return DAYS.filter((day) => kept.days?.includes(String(day)))
    return 'days' in schedule.when ? schedule.when.days : [1, 2, 3, 4, 5]
  })
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const of = (name: string) => String(fields.get(name))
    const account = props.accounts.find(({ id }) => id === of('account'))
    const [first, ...others] = days
    const when: When | null = once
      ? { _tag: 'Once', at: of('at') }
      : repeat === 'leftOver'
        ? { _tag: 'LeftOver' }
        : first === undefined
          ? null
          : repeat === 'weekly'
            ? { _tag: 'Weekly', days: [first, ...others], time: of('time') }
            : {
                _tag: 'Hourly',
                days: [first, ...others],
                every: Every.literals.find((it) => it === Number(of('every'))) ?? 1,
              }
    if (!account || !when) return
    const permission = of('permission') === 'ask' ? 'ask' : 'edit'
    const saved = {
      ...schedule,
      name: of('name'),
      message: of('message'),
      account: account.id,
      permission,
      finishes: of('permission') === 'edit',
      tellsEach: once ? schedule.tellsEach : fields.has('tellsEach'),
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
          value={repeat}
          onChange={({ target }) => setRepeat(target.value as Repeat)}
        >
          {Object.entries(REPEATS).map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
        {once && (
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
        )}
        {onDays && (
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
            {repeat === 'weekly' ? (
              <input
                required
                type="time"
                name="time"
                aria-label="Time"
                defaultValue={kept?.time ?? (schedule.when._tag === 'Weekly' ? schedule.when.time : '09:30')}
                className={FIELD}
              />
            ) : (
              <select
                name="every"
                aria-label="How often"
                defaultValue={kept?.every ?? (schedule.when._tag === 'Hourly' ? schedule.when.every : 2)}
                className={FIELD}
              >
                {Every.literals.map((hours) => (
                  <option key={hours} value={hours}>
                    {hours === 1 ? 'each hour' : `each ${hours} hours`}
                  </option>
                ))}
              </select>
            )}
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
      {repeat === 'leftOver' && (
        <About>
          Once a week, in the last 24 hours before this agent’s week resets: if {LEAST_LEFT}% is left and none of its
          chats works. Several go one after another, each if that much is still left.
        </About>
      )}
      <About>
        Starts a new chat with this message, and the model of your latest chat if that has the same agent, or else the
        agent’s default. Ask first waits before any change. With Edit files, the agent works to the end without you:
        Codex runs commands in the project, and Claude decides about them itself, with changes to a git project in a
        worktree of its own. What Claude would push, merge, publish or delete elsewhere waits for you.
      </About>
      {!once && (
        <>
          <label className="flex w-fit items-center gap-2">
            <input
              type="checkbox"
              name="tellsEach"
              className="accent-accent"
              defaultChecked={kept ? kept.tellsEach === 'on' : schedule.tellsEach}
            />
            Tell me each time
          </label>
          <About>
            For reminders. Otherwise your agent compares each report with the last one you were told, which takes a
            little of your plan, and only news reaches you: a run that says the same goes to the archive.
            {repeat === 'hourly' && ' Hours count from midnight, and none starts while the last one works or waits.'}
          </About>
        </>
      )}
      <div className="flex gap-2">
        <button
          type="submit"
          disabled={onDays && days.length === 0}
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

const saysOf = ({ at, how }: LastRun) => {
  if (how._tag === 'Same') return `${momentOf(at)} nothing new since ${momentOf(how.since)}`
  return how._tag === 'Blind' ? `${momentOf(at)} still can’t look, since ${momentOf(how.since)}` : momentOf(at)
}

/** When one starts for what is left over. */
const LeftOver = ({ account, since }: Pick<Schedule, 'account' | 'since'>) => {
  const usage = useAtomValue(usageAtom(account))
  const text = leftOverText(AsyncResult.isSuccess(usage) ? usage.value : null, since, useAtomValue(nowAtom))
  return <span title={text}>{text}</span>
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
  const workspace = useAtomValue(workspaceAtom)
  const threads = AsyncResult.isSuccess(workspace) ? workspace.value.threads : []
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
        {schedules.map(({ last, since, ...schedule }) => {
          const { id, name } = schedule
          if (editing === id) return <li key={id}>{form(schedule)}</li>
          const next = schedule.on ? nextRun(schedule.when, since) : null
          const run = last && threads.find((thread) => thread.id === last.threadId)
          return (
            <li key={id}>
              <div className="flex items-center gap-1">
                <span className="truncate">{name}</span>
                {last && run && (
                  <button
                    type="button"
                    title={`Open the last run of ${name}`}
                    className="truncate rounded px-1 text-muted hover:text-text"
                    onClick={() => open(run.id)}
                  >
                    {askedAt(run.state) === null ? saysOf(last) : `${momentOf(last.at)} waits for you`}
                  </button>
                )}
                <span className="min-w-0 flex-1 truncate px-1 text-muted">
                  {schedule.on && schedule.when._tag === 'LeftOver' ? (
                    <LeftOver account={schedule.account} since={since} />
                  ) : next === null ? (
                    'Off'
                  ) : (
                    `next ${run ? momentOf(next) : dayMomentOf(next)}`
                  )}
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
              </div>
              {next !== null && accounts.find(({ id }) => id === schedule.account)?.provider === 'claude' && (
                <SignInEnd account={schedule.account} at={next} />
              )}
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
            tellsEach: false,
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
