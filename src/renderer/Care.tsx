import { RegistryContext, useAtom, useAtomRefresh, useAtomValue } from '@effect/atom-react'
import { Effect, Stream } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import { useContext, useEffect } from 'react'
import { commandOf } from '../shared/commands.ts'
import { type Item, isActive, type Place, type ProjectId, type Thread, type ThreadId } from '../shared/domain.ts'
import { keepGoingIn, keepGoingLabel, keepGoingTitle } from '../shared/keepGoing.ts'
import { besideSignIn, endedUnheard } from '../shared/limits.ts'
import { momentOf } from '../shared/obstacleText.ts'
import type { Care } from '../shared/rpc/care.ts'
import { checkIn, isMerged, waitingNews } from '../shared/transcript.ts'
import { Backend, type Call } from './backend.ts'
import { useCall } from './call.ts'
import { useAppCommands } from './commands.ts'
import { folderAtom } from './files/state.ts'
import { once } from './once.ts'
import { holds } from './projectRows.ts'
import { Switch } from './Switch.tsx'
import { draftAtom } from './ui.ts'
import { whileVisible } from './visible.ts'
import { SavedInput } from './WorktreeList.tsx'

const watchedAtom = Backend.runtime
  .atom(Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchCare', undefined)))))
  .pipe(Atom.keepAlive)
const NONE: Care = { commands: {}, bots: {}, offers: {}, threads: {} }
const careAtom = Atom.make((get) => AsyncResult.getOrElse(get(watchedAtom), () => NONE))

export const useHasCheck = (projectId: ProjectId) =>
  holds(useAtomValue(watchedAtom), ({ commands }) => commands[projectId] !== undefined)
/** The command that checks an agent's work in a project. Only the user sets it, never the repo. */
export const CheckCommand = ({ projectId }: { readonly projectId: ProjectId }) => {
  const { commands } = useAtomValue(careAtom)
  const call = useCall()
  return (
    <SavedInput
      label="Check command"
      placeholder="Such as pnpm test"
      value={commands[projectId] ?? ''}
      onSave={async (command) => {
        await call((client) => client('SetCheckCommand', { projectId, command }))
      }}
    />
  )
}

/** No rule of a project allows a push for good, so only one permission does without the question. */
const aboutPushes = ({ permission }: Thread) => (permission === 'full' ? '' : '. Each push waits for your yes')

/** Whether the message box asks for it, and until when. */
const askedAtom = Atom.family((id: ThreadId) => Atom.make((get) => keepGoingIn(get(draftAtom(id)), Date.now())))
/** Whether the user switched off what the message box asks for. */
const declinedAtom = Atom.family((_: ThreadId) => Atom.make(false).pipe(Atom.keepAlive))
/** Read as a message goes: whether its words keep the agent going. */
export const useAskedToKeepGoing = (threadId: ThreadId) => {
  const registry = useContext(RegistryContext)
  return (text: string) => (registry.get(declinedAtom(threadId)) ? null : keepGoingIn(text, Date.now()))
}
/** Tells how a thread is kept going. Null when it isn't. */
export const useKept = () => {
  const { threads } = useAtomValue(careAtom)
  return (threadId: ThreadId) => threads[threadId]?.going ?? null
}
export const useKeptGoing = (threadId: ThreadId | null) => {
  const keptOf = useKept()
  return threadId === null ? null : keptOf(threadId)
}

const KeepGoing = ({ thread }: { readonly thread: Thread }) => {
  const { id: threadId, permission, planning, provider, state } = thread
  const call = useCall()
  const kept = useKeptGoing(threadId)
  const asked = useAtomValue(askedAtom(threadId))
  const [declined, setDeclined] = useAtom(declinedAtom(threadId))
  const isAsked = asked !== null
  // What is written next is about something else.
  useEffect(() => {
    if (!isAsked) setDeclined(false)
  }, [isAsked])
  if (!kept && (!isAsked || planning)) return null
  const change = (on: boolean) => {
    setDeclined(isAsked && !on)
    if (kept) void call((client) => client('KeepGoing', { threadId, going: null }))
  }
  return (
    <>
      <Switch
        label={keepGoingLabel((declined ? null : asked?.until) ?? kept?.until ?? null)}
        title={keepGoingTitle((asked ?? kept)?.until ?? null, permission === 'full', provider === 'claude')}
        checked={kept !== null || !declined}
        disabled={false}
        onChange={change}
      />
      {kept?.goesOnBy != null && !isActive(state) && (
        <span className="self-center">Goes on by {momentOf(kept.goesOnBy)}</span>
      )}
    </>
  )
}

const FIX = commandOf('fix').title
const aboutFixing = (command = 'the check') =>
  `Sends the agent the output when ${command} fails after a turn, at most 3 times in a row`
const startFixing =
  (threadId: ThreadId): Call =>
  (client) =>
    client('SetFixing', { threadId, on: true })

/** What goes to a thread's agent by itself. Whatever is on can be seen, and switched off, wherever the panels are. */
export const CareSwitches = ({ thread }: { readonly thread: Thread }) => {
  const { id: threadId, projectId } = thread
  const { commands, threads } = useAtomValue(careAtom)
  const { fixing, pullRequest } = threads[threadId] ?? { fixing: false, pullRequest: null }
  const command = commands[projectId]
  const call = useCall()
  const isOffered = command !== undefined && !fixing && !thread.archived
  useAppCommands(isOffered ? [{ id: 'fix', run: () => void call(startFixing(threadId)) }] : [])
  return (
    <>
      <KeepGoing thread={thread} />
      {fixing && (
        <Switch
          label={FIX}
          title={aboutFixing(command)}
          checked
          disabled={false}
          onChange={() => void call((client) => client('SetFixing', { threadId, on: false }))}
        />
      )}
      {pullRequest !== null && (
        <Switch
          label={`Look after #${pullRequest}`}
          title={`Sends the agent what is new on the pull request, and asks it to commit and push${aboutPushes(thread)}`}
          checked
          disabled={false}
          onChange={() => void call((client) => client('LookAfter', { threadId, pullRequest: null }))}
        />
      )}
    </>
  )
}

/** The number of the pull request that a thread looks after. */
export const useLookedAfter = (threadId: ThreadId | null) => {
  const { threads } = useAtomValue(careAtom)
  return threadId === null ? null : (threads[threadId]?.pullRequest ?? null)
}

const ABOUT_BOTS =
  'Sends the agent what this bot says of the code, once it has been quiet for 2 minutes. The agent is told that a bot may be wrong, and resolves what it has fixed and pushed. For all chats of this project, but never with the code of a fork'

/** The bots switched off since the app started: they stay in the list, so that a slip can be put right. */
const switchedOffAtom = Atom.family((_: ProjectId) => Atom.make<ReadonlyArray<string>>([]).pipe(Atom.keepAlive))

/** Lets the agent of a thread look after the pull request of its branch. `bots` began a discussion in its code. */
export const LookAfter = (props: {
  readonly number: number
  readonly thread: Thread
  readonly bots: ReadonlyArray<string>
}) => {
  const { number, thread } = props
  const { id: threadId, projectId } = thread
  const call = useCall()
  const { bots } = useAtomValue(careAtom)
  const isOn = useLookedAfter(threadId) === number
  const heard = bots[projectId] ?? []
  const [switchedOff, setSwitchedOff] = useAtom(switchedOffAtom(projectId))
  const hear = (bot: string, on: boolean) => {
    if (!on) setSwitchedOff([...switchedOff, bot])
    void call((client) => client('HearBot', { projectId, bot, on }))
  }
  return (
    <div className="space-y-1 pt-1 text-xs text-muted">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Switch
          label={`Look after #${number}`}
          checked={isOn}
          disabled={false}
          onChange={(on) => void call((client) => client('LookAfter', { threadId, pullRequest: on ? number : null }))}
        />
        <span>
          The agent gets failed checks, review comments and conflicts, and is asked to commit and push
          {aboutPushes(thread)}.
        </span>
      </div>
      {isOn &&
        // Those that may speak can be seen, also before they do.
        [...new Set([...props.bots, ...heard, ...switchedOff])].sort().map((bot) => (
          <div key={bot} className="flex">
            <Switch
              label={`Also comments by ${bot}`}
              title={ABOUT_BOTS}
              checked={heard.includes(bot)}
              disabled={false}
              onChange={(on) => hear(bot, on)}
            />
          </div>
        ))}
    </div>
  )
}

/** Whether its agent doesn't know how what it left running ended. Claude hears of that by itself. */
const hasEnded = ({ provider }: Thread, items: ReadonlyArray<Item>) =>
  provider !== 'claude' && endedUnheard(items).length > 0

/**
 * Lets the agent have what is new on the pull request after a turn that was stopped or failed, or go on once that was
 * merged.
 */
export const NewsButton = (props: {
  readonly thread: Thread
  readonly items: ReadonlyArray<Item>
  readonly className: string
  readonly onSend: () => void
  readonly onGoOn: () => void
}) => {
  const { className, items, onGoOn, onSend, thread } = props
  const { threads } = useAtomValue(careAtom)
  const number = waitingNews(items)?.content.newsOf
  const isWaiting = number !== undefined && number === threads[thread.id]?.pullRequest
  const goesOn = !isWaiting && besideSignIn(thread.queue).length === 0 && isMerged(items)
  // Telling how a command ended brings along a merge, and any news after it.
  if (thread.archived || hasEnded(thread, items) || !(isWaiting || goesOn)) return null
  return (
    <div data-asks>
      <button
        type="button"
        title={
          goesOn
            ? 'Asks the agent to go on. It hears that the pull request was merged, also with a message of yours'
            : 'Sends the news to the agent, which may commit and push'
        }
        className={className}
        onClick={once(goesOn ? onGoOn : onSend)}
      >
        Go on
      </button>
    </div>
  )
}

/** Tells an agent that doesn't hear of it how what it left running ended. */
export const EndedButton = (props: {
  readonly thread: Thread
  readonly items: ReadonlyArray<Item>
  readonly className: string
  readonly onSend: () => void
}) => {
  const { className, items, onSend, thread } = props
  if (thread.archived || !hasEnded(thread, items)) return null
  return (
    <div data-asks>
      <button type="button" title="Tells the agent how its command ended" className={className} onClick={once(onSend)}>
        Go on
      </button>
    </div>
  )
}

/** Sends the agent the check that has just failed, and those that fail from then on. */
export const FixButton = (props: {
  readonly thread: Thread
  readonly items: ReadonlyArray<Item>
  readonly className: string
  readonly onFix: (request: Call) => void
}) => {
  const { className, items, onFix, thread } = props
  const { commands, threads } = useAtomValue(careAtom)
  const command = commands[thread.projectId]
  const isFailed = checkIn(items)?.status === 'failed'
  if (!isFailed || command === undefined || threads[thread.id]?.fixing || thread.archived) return null
  return (
    // Without `data-asks`: it asks nothing, so ⇧Tab in the message box goes on switching Plan first.
    <div>
      <button
        type="button"
        title={aboutFixing(command)}
        className={className}
        onClick={once(() => onFix(startFixing(thread.id)))}
      >
        {FIX}
      </button>
    </div>
  )
}

/** Offers the tests that the agent ran as the project's check, until the next message. */
export const CheckOffer = (props: {
  readonly thread: Thread
  readonly items: ReadonlyArray<Item>
  readonly className: string
  readonly onAnswer: (request: Call) => void
}) => {
  const { className, items, onAnswer, thread } = props
  const offer = useAtomValue(careAtom).offers[thread.id]
  const last = items.findLast(({ content }) => content._tag === 'UserMessage')
  if (offer?.after !== last?.id || offer?.projectId !== thread.projectId || thread.archived) return null
  const { command, projectId } = offer
  const answer = (command: string) =>
    once(() => onAnswer((client) => client('SetCheckCommand', { projectId, command })))
  return (
    // Without `data-asks`, as with `FixButton`: it can wait.
    <section aria-label="Check" className="flex flex-wrap items-center gap-2">
      <p>
        Run <code className="font-mono">{command}</code> after each turn that changes files?
      </p>
      <button
        type="button"
        title="The app then runs it by itself, without asking. You can change it on the project’s page"
        className={className}
        onClick={answer(command)}
      >
        Yes
      </button>
      <button type="button" title="Not asked again in this project" className={className} onClick={answer('')}>
        No
      </button>
    </section>
  )
}

/** By folder too, as a chat can move to another one. */
const passedIn = Atom.family(({ place }: { readonly place: Place; readonly folder: string }) =>
  Backend.runtime.atom(
    whileVisible(Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchPassed', { place }))))),
  ),
)
/** The project's check if that passed on exactly the code that is there now. Null unless that is certain. */
export const usePassed = (place: Place) => {
  const { commands } = useAtomValue(careAtom)
  const atom = passedIn({ place, folder: useAtomValue(folderAtom(place)) })
  const result = useAtomValue(atom)
  const refresh = useAtomRefresh(atom)
  const command = AsyncResult.isSuccess(result) ? result.value : null
  return { command: command !== null && command === commands[place.projectId] ? command : null, refresh }
}
