import { useAtom, useAtomSet, useAtomValue } from '@effect/atom-react'
import { Effect } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import {
  type Account,
  type Answer,
  type Approval,
  ApprovalId,
  accountLabel,
  answersIn,
  askedAtWork,
  askedBy,
  type Decision,
  type Item,
  isActive,
  isChecking,
  isRefusal,
  isRestoring,
  type Message,
  PERSISTENT,
  type Permission,
  PROVIDER_NAMES,
  type Settings,
  type Thread,
  type ThreadId,
} from '../shared/domain.ts'
import { besideSignIn, GO_ON, isInTheWay, obstacleIn, takeOver, unsentIn } from '../shared/limits.ts'
import { lineCommand } from '../shared/lineCommand.ts'
import { progressOf } from '../shared/obstacleText.ts'
import { listNow } from '../shared/oneByOne.ts'
import {
  answeredBy,
  answersAsText,
  askingIn,
  DECIDE_YOURSELF,
  questionsIn,
  repliesIn,
  seenIn,
  wentOnIn,
} from '../shared/openQuestions.ts'
import { checkIn, itemsAfter, type Transcript as Said, toHandOver } from '../shared/transcript.ts'
import { AgentPicker } from './AgentPicker.tsx'
import { askForFocus } from './areas.ts'
import { type Call, catalogsAtom, preferencesAtom, transcriptAtom } from './backend.ts'
import { withoutGaps } from './blankRuns.ts'
import {
  CareSwitches,
  CheckOffer,
  EndedButton,
  FixButton,
  NewsButton,
  useAskedToKeepGoing,
  useKeptGoing,
} from './Care.tsx'
import { ChooseModels, useCompare } from './ChooseModels.tsx'
import { Composer, renameCommand, type Send, sideCommand } from './Composer.tsx'
import { errorAtom, useCall } from './call.ts'
import { type Chosen, stillWaiting } from './chosen.ts'
import { FileDiff } from './Diff.tsx'
import { Since } from './FinishLine.tsx'
import { FollowUpLine } from './FollowUp.tsx'
import { ShortPaths } from './files/FileLink.tsx'
import { HeldBackLine } from './HeldBackLine.tsx'
import { IconButton } from './Icon.tsx'
import { AskedContext } from './ItemView.tsx'
import { LookoutLine } from './Lookout.tsx'
import { MoreBelow } from './MoreBelow.tsx'
import { MoveLineView } from './MoveLine.tsx'
import { ObstacleCard } from './ObstacleCard.tsx'
import { once } from './once.ts'
import { PlanView } from './PlanView.tsx'
import { ProviderIcon } from './ProviderIcon.tsx'
import { PanelButtons } from './panels.tsx'
import { QuestionCard, rewritesAtom, useChosen, useForgetChoices, useStay } from './QuestionCard.tsx'
import { RenameInput } from './RenameInput.tsx'
import { SecondAnswerLine } from './SecondAnswer.tsx'
import { SideQuestion, useSideQuestions } from './SideQuestion.tsx'
import { resolve } from './settings.ts'
import { comparedAtom, groupAtom, mainOfAtom } from './startAtoms.ts'
import { ThreadTicket } from './TicketLink.tsx'
import { Transcript, type TranscriptControls } from './Transcript.tsx'
import { useRunLine } from './terminal/state.ts'
import { NearLimit } from './Usage.tsx'
import {
  draftAtom,
  draftImagesAtom,
  draftsAtom,
  openedAtom,
  openedProjectAtom,
  placeOf,
  putBackAtom,
  sentAtom,
  targetAtom,
} from './ui.ts'
import { nextCard, useAnswering } from './useAnswering.ts'
import { MERGES, useMerge } from './useMerge.ts'
import { GoneFolder, WherePicker } from './WherePicker.tsx'

const DECISIONS: Record<Decision, string> = {
  accept: 'Allow once',
  acceptForSession: 'Allow for this session',
  acceptInProject: 'Always allow in this project',
  decline: 'Decline',
}

const AlwaysAllow = (props: { readonly rules: ReadonlyArray<string> }) => (
  <>
    Always allow{' '}
    {props.rules.map((rule, index) => (
      <Fragment key={rule}>
        {index > 0 && ' and '}
        <code>{rule}</code>
      </Fragment>
    ))}{' '}
    in this project
  </>
)

const CARD_BUTTON = 'rounded border border-line px-3 py-1 hover:bg-panel disabled:opacity-50'

/** Takes the reason from the message box. A plain no leaves that alone, as it may hold the next message. */
const DeclineWhy = (props: {
  readonly thread: Pick<Thread, 'id' | 'provider'>
  readonly busy: boolean
  readonly onDecide: (answer: Answer) => Promise<boolean>
}) => {
  const { id, provider } = props.thread
  const [text, setText] = useAtom(draftAtom(id))
  const images = useAtomValue(draftImagesAtom(id))
  const putBack = useAtomSet(putBackAtom)
  if (text.trim() === '' || images.length > 0 || lineCommand({ text }) !== null) return null
  const decline = async () => {
    // At once, or what is typed next would go too.
    setText('')
    if (!(await props.onDecide({ _tag: 'Refusal', because: text }))) putBack({ id, message: { text, images } })
  }
  return (
    <button
      type="button"
      disabled={props.busy}
      className={CARD_BUTTON}
      title={`Sends what is in the message box${provider === 'claude' ? '' : `. ${PROVIDER_NAMES[provider]} may stop for it`}`}
      onClick={once(decline)}
    >
      Decline and say why
    </button>
  )
}

/** A text without its long gaps. */
const Gapless = ({ children }: { readonly children: string }) =>
  withoutGaps(children).map((part, at) => (
    <span key={at} className={`block ${typeof part === 'number' ? 'text-muted' : ''}`}>
      {typeof part === 'number' ? `${part} blank lines` : part}
    </span>
  ))

const ApprovalCard = (props: {
  readonly threadId: ThreadId
  readonly approval: Extract<Approval, { _tag: 'Action' }>
  readonly boxOf: Pick<Thread, 'id' | 'provider'> | undefined
  readonly onDecide: (answer: Answer) => Promise<boolean>
}) => {
  const { approval } = props
  const { changes = [], id, message } = approval
  const detail = message ? message.about : approval.detail
  // A long change leaves the others out of sight.
  const names = changes.length > 1 && changes.map(({ kind, path }) => `${kind} ${path}`).join('\n')
  const [busy, setBusy] = useState(false)
  const card = useRef<HTMLElement>(null)
  /** An edit that was left open comes back with the chat, and must not take the keys meant for the message box. */
  const isAskedFor = useRef(false)
  const [{ [id]: rewrite }, setRewrites] = useAtom(rewritesAtom(props.threadId))
  const change = (text?: string) =>
    setRewrites(({ [id]: _, ...others }) => (text === undefined ? others : { ...others, [id]: text }))
  const decide = async (answer: Answer) => {
    setBusy(true)
    const done = await props.onDecide(answer)
    if (!done) setBusy(false)
    return done
  }
  const sendRewrite = () => {
    if (busy || rewrite === undefined || rewrite.trim() === '') return
    void decide(rewrite === message?.text ? 'accept' : { _tag: 'Rewritten', text: rewrite })
  }
  return (
    <section
      ref={card}
      aria-label={approval.title}
      data-waiting={approval.id}
      tabIndex={-1}
      className="space-y-2 rounded-lg border border-warn p-3 wrap-anywhere"
    >
      <h3 className="font-semibold">{approval.title}</h3>
      {(detail || message || changes.length > 0) && (
        <MoreBelow>
          {names && (
            <pre className="font-mono whitespace-pre-wrap">
              <ShortPaths>{names}</ShortPaths>
            </pre>
          )}
          {/* As it is: a shorter path in a command is another command. */}
          {detail && (
            <pre className="font-mono whitespace-pre-wrap">
              <Gapless>{detail}</Gapless>
            </pre>
          )}
          {/* Not drawn as Markdown, in which a link says something else than where it leads. */}
          {message && rewrite === undefined && (
            <div className="border-l-2 border-line pl-3 text-sm whitespace-pre-wrap">
              <Gapless>{message.text}</Gapless>
            </div>
          )}
          {changes.map((change, at) => (
            <FileDiff key={at} change={change} className="" />
          ))}
        </MoreBelow>
      )}
      {rewrite !== undefined && (
        <textarea
          ref={(box) => {
            if (!box || !isAskedFor.current) return
            isAskedFor.current = false
            box.focus()
          }}
          aria-label="Text to send"
          readOnly={busy}
          className="field-sizing-content max-h-96 min-h-16 w-full resize-none rounded-lg border border-line bg-panel px-3 py-2"
          value={rewrite}
          onChange={({ target }) => change(target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || !event.metaKey) return
            event.preventDefault()
            sendRewrite()
          }}
        />
      )}
      {approval.by && <p className="text-muted">{askedBy(approval.by)}</p>}
      {approval.says && <p className="text-muted">{approval.says}</p>}
      {approval.reason && <p className="text-muted">{approval.reason}</p>}
      {approval.covers && rewrite === undefined && (
        <p className="text-muted">
          “{DECISIONS.acceptForSession}” covers: {approval.covers}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {rewrite !== undefined && (
          <button
            type="button"
            disabled={busy || rewrite.trim() === ''}
            className={CARD_BUTTON}
            title="⌘⏎"
            onClick={once(sendRewrite)}
          >
            Send this
          </button>
        )}
        {(rewrite === undefined ? approval.options : (['decline'] as const)).map((option) => (
          <button
            key={option}
            type="button"
            disabled={busy}
            className={CARD_BUTTON}
            onClick={once(() => decide(option))}
          >
            {option === 'acceptInProject' && approval.rules ? (
              <AlwaysAllow rules={approval.rules} />
            ) : (
              DECISIONS[option]
            )}
          </button>
        ))}
        {message?.canChange && (
          <button
            type="button"
            disabled={busy}
            className={CARD_BUTTON}
            onClick={once(() => {
              if (rewrite === undefined) isAskedFor.current = true
              else card.current?.focus()
              change(rewrite === undefined ? message.text : undefined)
            })}
          >
            {rewrite === undefined ? 'Change' : 'Back to Claude’s'}
          </button>
        )}
        {props.boxOf && <DeclineWhy thread={props.boxOf} busy={busy} onDecide={decide} />}
      </div>
    </section>
  )
}

/** Whatever the agent waits for. */
export const ApprovalView = (props: {
  readonly threadId: ThreadId
  readonly approval: Approval
  /** The chat whose message box is next to it. */
  readonly boxOf?: Pick<Thread, 'id' | 'provider'>
  readonly onAnswer: (answer: Answer) => Promise<boolean>
}) =>
  props.approval._tag === 'Questions' ? (
    <QuestionCard threadId={props.threadId} approval={props.approval} onAnswer={props.onAnswer} />
  ) : (
    <ApprovalCard threadId={props.threadId} approval={props.approval} boxOf={props.boxOf} onDecide={props.onAnswer} />
  )

/** The card of what the agent asks while it goes on. */
const ASIDE = ApprovalId.make('aside')
/** The buttons for the question at the end of a turn. */
const REPLIES = ApprovalId.make('replies')
/** What the agent asks while it goes on. `onSend` is for the answer, as it gets that as a message. */
export const AsideCard = (props: {
  readonly threadId: ThreadId
  readonly asking: ReadonlyArray<Item>
  readonly onSend: (message: Message) => Promise<boolean>
}) => {
  const { asking, threadId } = props
  const call = useCall()
  const questions = questionsIn(asking)
  const wentOn = wentOnIn(asking)
  const answer = (answer: Answer) => {
    const answers = answersIn(answer)
    if (!answers && wentOn !== null) return call((client) => client('LeaveUnanswered', { threadId }))
    const text = answers ? answersAsText(questions, answers, wentOn !== null) : DECIDE_YOURSELF
    return props.onSend({ text, images: [], upTo: asking.at(-1)?.id ?? null })
  }
  return (
    <QuestionCard
      // Another one takes the place of what was answered.
      key={asking[0]?.id}
      threadId={threadId}
      approval={{ _tag: 'Questions', id: ASIDE, questions }}
      wentOn={wentOn}
      onAnswer={answer}
    />
  )
}

/** What the agent asks while it goes on, and its card. */
export const useAside = (thread: Thread, transcript: Said | null, send: (message: Message) => Promise<boolean>) => {
  const asking = useMemo(() => {
    // A message would stop the agent then, and the request with it.
    if (!transcript || transcript.approvals.length > 0) return []
    return askingIn(transcript.items, thread)
    // The rest of the chat changes often, and would make another list.
  }, [transcript, thread.handed.join()])
  return { asking, card: asking.length > 0 && <AsideCard threadId={thread.id} asking={asking} onSend={send} /> }
}

/** Whether a step has yet to do anything. Until then the card that asks for it says all there is. */
const isUntouched = ({ content, status }: Item) =>
  status === 'running' && !('output' in content && content.output !== '')

export const ThreadView = ({
  thread: saved,
  accounts,
  call,
}: {
  readonly thread: Thread
  readonly accounts: ReadonlyArray<Account>
  readonly call: (request: Call) => Promise<boolean>
}) => {
  const result = useAtomValue(transcriptAtom(saved.id))
  const controls = useRef<TranscriptControls>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  // Shown at once, until it is saved.
  const [chosen, setChosen] = useState<Chosen | null>(null)
  const before = useRef(saved)
  /** How many choices are on their way. */
  const [unsaved, setUnsaved] = useState(0)
  // Not at the reply alone, as that can be here before the workspace is. The old choice would be back for a moment.
  useEffect(() => {
    if (unsaved === 0) setChosen((chosen) => chosen && stillWaiting(chosen, before.current, saved))
  }, [saved, unsaved])
  const [renaming, setRenaming] = useState(false)
  // Looking at it takes that away.
  const [{ unread, unreadFrom }] = useState(saved)
  const setDraft = useAtomSet(draftsAtom)
  const setOpened = useAtomSet(openedAtom)
  const setSent = useAtomSet(sentAtom)
  const project = useAtomValue(openedProjectAtom)
  const saving = useRef(Promise.resolve(true))
  const thread = { ...saved, ...chosen }
  const threadId = thread.id
  const agent = PROVIDER_NAMES[thread.provider]
  const transcript = AsyncResult.isSuccess(result) ? result.value : null
  const newcomer =
    transcript &&
    thread.providerThreadOf !== null &&
    thread.providerThreadOf !== thread.account &&
    toHandOver(itemsAfter(transcript.items, thread.away[thread.account]?.upTo ?? null)).length > 0
      ? accounts.find(({ id }) => id === thread.account)
      : undefined

  const group = useAtomValue(groupAtom(threadId))
  const main = useAtomValue(mainOfAtom(threadId))
  const { busy: merging, merge } = useMerge()
  /** Sends the message once the models for it are chosen. */
  const [choosing, setChoosing] = useState<Send | null>(null)
  const compare = useAtomSet(comparedAtom)
  const steps = transcript?.items.findLast(({ content }) => content._tag === 'Plan')
  useEffect(() => input.current?.focus(), [])
  useAnswering(threadId, transcript !== null)
  const questions = useSideQuestions(threadId)
  const setError = useAtomSet(errorAtom)

  const save = (choice: Chosen, request: Call) => {
    before.current = saved
    setChosen({ ...chosen, ...choice })
    setUnsaved((count) => count + 1)
    const save = saving.current
      .then(() => call(request))
      .then((done) => {
        if (!done) setChosen(null)
        setUnsaved((count) => count - 1)
        return done
      })
    saving.current = save
    // Only a message that was already waiting is held back.
    void save.then((done) => {
      if (!done && saving.current === save) saving.current = Promise.resolve(true)
    })
    return save
  }
  const configure = ({ id: accountId, provider }: Account, settings: Settings) =>
    save({ provider, account: accountId, settings }, (client) =>
      client('ConfigureThread', { threadId, accountId, settings }),
    )
  /** Ends the planning too, in one go: of two choices the older one could show again for a moment. */
  const permit = (permission: Permission) =>
    save({ permission, planning: false }, (client) =>
      client('SetPermission', { threadId, permission }).pipe(
        Effect.andThen(client('SetPlanning', { threadId, planning: false })),
      ),
    )
  const plan = (planning: boolean) => save({ planning }, (client) => client('SetPlanning', { threadId, planning }))
  const rename = (title: string | null) => {
    setRenaming(false)
    if (title !== null) void call((client) => client('RenameThread', { threadId, title }))
  }
  const active = isActive(thread.state)
  const catalog = useAtomValue(catalogsAtom(thread.projectId)).get(thread.account)
  const { effort, ultracode } =
    catalog && AsyncResult.isSuccess(catalog)
      ? resolve(catalog.value, thread.settings, thread.provider).shown
      : thread.settings
  /** Its turn can last for a day, and a message also wakes it. */
  const joins = thread.state._tag === 'Running' && !thread.planning && effort === PERSISTENT && !ultracode
  const askedToKeepGoing = useAskedToKeepGoing(threadId)
  const kept = useKeptGoing(threadId)
  const isKeptGoing = kept !== null
  const runLine = useRunLine(placeOf(thread.projectId, threadId))
  const markSent = () => setSent((sent) => new Set(sent).add(threadId))
  const send = async (message: Message, now: boolean) => {
    const title = renameCommand(message)
    if (title === '') {
      setRenaming(true)
      return true
    }
    if (title !== null) return call((client) => client('RenameThread', { threadId, title }))
    const aside = sideCommand(message)
    if (aside !== null) {
      if (message.images.length > 0) {
        setError('An image can’t go with a question on the side.')
        return false
      }
      questions.ask(aside)
      return true
    }
    markSent()
    if (!(await saving.current)) return false
    controls.current?.follow()
    const seen = transcript && seenIn(transcript.items)
    return call((client) =>
      client('SendTurn', {
        threadId,
        message: { ...seen, ...message },
        when: now ? 'now' : joins ? 'join' : 'afterTurn',
      }),
    )
  }
  const { chosenOn, forget } = useChosen(threadId)
  const cardFor = (message: Message) => answeredBy(message, thread.provider, transcript?.approvals ?? [])
  const answerWith = async (card: NonNullable<ReturnType<typeof cardFor>>, words: string) => {
    controls.current?.follow()
    const answer = { _tag: 'Words', text: [chosenOn(card), words].filter(Boolean).join('\n\n') } as const
    const done = await call((client) => client('Respond', { threadId, approvalId: card.id, answer }))
    if (done) forget(card)
    return done
  }
  /** Only the message box shows what its words do: that they are a command, and the switch. */
  const sendFromBox = async (message: Message, now: boolean) => {
    const line = lineCommand(message)
    if (line !== null) {
      if (message.images.length > 0) {
        setError('An image can’t go with a command.')
        return false
      }
      markSent()
      return runLine(line)
    }
    const card = cardFor(message)
    const going = thread.planning || renameCommand(message) !== null ? null : askedToKeepGoing(message.text)
    // Not again with what is written later in the same run.
    const isSent = await (card
      ? answerWith(card, message.text)
      : send(going && !isKeptGoing ? { ...message, leaves: true } : message, now))
    if (isSent && going) void call((client) => client('KeepGoing', { threadId, going }))
    return isSent
  }
  const { asking, card: aside } = useAside(thread, transcript, (message) => send(message, true))
  useForgetChoices(threadId, transcript?.approvals.length === 0 && asking.length === 0)
  const stay = useStay(threadId, transcript?.approvals ?? [])
  const sendAgain = async () => {
    if (!(await saving.current)) return false
    controls.current?.follow()
    return call((client) => client('SendAgain', { threadId }))
  }
  const askOthers = (ask: (message: Message) => Call) => async (message: Message) => {
    if (renameCommand(message) !== null || sideCommand(message) !== null) return send(message, false)
    markSent()
    if (!(await saving.current) || !(await call(ask(message)))) return false
    return true
  }
  const askAll = askOthers(
    (message) => (client) =>
      client('AskAll', { threadId, message }).pipe(Effect.tap(() => Effect.sync(() => compare(threadId)))),
  )
  const sendLines = askOthers((message) => {
    controls.current?.follow()
    return (client) => client('SendLines', { threadId, message })
  })
  const compareWith = useCompare()
  const items = transcript?.items ?? []
  const list = listNow(items, thread.queue, active)
  const isTalk = items.some(({ content }) => content._tag === 'UserMessage')
  const failure = active ? null : obstacleIn(items)
  const obstacle = failure && isInTheWay(thread, failure) ? failure : null
  const unsent = active ? null : unsentIn(items)
  const isPlanAbove =
    active && steps?.status === 'running' && steps.content._tag === 'Plan' && steps.content.steps.length > 0
  // Only the agent's own words may have the time of a limit without one.
  const isTold =
    obstacle !== null && obstacle._tag !== 'CutOff' && !(obstacle._tag === 'Limit' && obstacle.resetsAt === null)
  /** What is said outside the transcript for now. */
  const elsewhere = isPlanAbove
    ? steps
    : isTold
      ? items.findLast(({ content, status }) => content._tag === 'Notice' && status === 'failed')
      : undefined
  const approvals = transcript?.approvals
  const asked = useMemo(
    () => approvals?.flatMap((it) => (it._tag === 'Action' && it.item ? [it.item] : [])) ?? [],
    [approvals],
  )
  const told = useMemo(
    () =>
      items.filter(
        (item) => item !== elsewhere && !asking.includes(item) && !(asked.includes(item.id) && isUntouched(item)),
      ),
    [transcript, elsewhere, asking],
  )
  // What the user chose elsewhere may be a step that only its card shows. Left alone, it would be gone to once answered.
  const [target, setTarget] = useAtom(targetAtom)
  useEffect(() => {
    if (target?.threadId !== threadId || told.some(({ id }) => id === target.itemId)) return
    const card = asking.some(({ id }) => id === target.itemId)
      ? ASIDE
      : approvals?.find((it) => it._tag === 'Action' && it.item === target.itemId)?.id
    if (!card) return
    document.querySelector<HTMLElement>(`[data-waiting="${CSS.escape(card)}"]`)?.focus()
    setTarget(null)
  }, [target, approvals, told])
  /** For what takes away the button that has the focus: a function that moves it once that is done. */
  const passFocus = () => {
    const mayFocus = askForFocus()
    return (card?: HTMLElement) => {
      // Null once something else is open, which may have cards of its own.
      if (input.current && mayFocus()) (card ?? input.current).focus()
    }
  }
  const thenFocus = async (go: () => Promise<boolean>) => {
    const moveOn = passFocus()
    if (await go()) moveOn()
  }
  const continueWith = async (account: Account, settings: Settings) => {
    const message = takeOver(items)
    return (await configure(account, settings)) && send(message, false)
  }
  const respond = async (approvalId: ApprovalId, answer: Answer) => {
    const moveOn = passFocus()
    const done = await call((client) => client('Respond', { threadId, approvalId, answer }))
    if (done) moveOn(nextCard(approvalId))
    // The text is back in the box.
    else if (isRefusal(answer)) moveOn()
    return done
  }

  /** What is new goes before where the user was. Only a reply is read from its start. */
  const isNews = unread !== null || askedAtWork(thread.state) !== null
  const opensAt = !isNews ? 'before' : unread !== null && thread.state._tag === 'Idle' ? { replyTo: unreadFrom } : 'end'
  const last = transcript?.items.findLast(({ content }) => ['UserMessage', 'Proposal'].includes(content._tag))?.content
  const proposal = last?._tag === 'Proposal' ? last.text : null
  const rests = !active && !isChecking(thread.state) && !obstacle && !unsent
  const replies = rests && !aside && proposal === null ? repliesIn(items, thread) : []
  const preferences = useAtomValue(preferencesAtom)
  // The agent's own replies are the better guess.
  const mayGuess =
    AsyncResult.isSuccess(preferences) &&
    preferences.value.guesses.on &&
    rests &&
    checkIn(items)?.status !== 'running' &&
    !aside &&
    proposal === null &&
    replies.length === 0 &&
    approvals?.length === 0 &&
    thread.queue.length === 0 &&
    !thread.planning
  const build = async () => {
    const moveOn = passFocus()
    void plan(false)
    await send({ text: 'Go ahead with this plan.', images: [] }, false)
    moveOn()
  }
  const buildElsewhere = (proposal: string) =>
    call((client) =>
      client('CreateThread', {
        projectId: thread.projectId,
        path: thread.worktree?.path ?? null,
        like: thread.id,
      }).pipe(
        Effect.tap(({ id }) =>
          Effect.sync(() => {
            setDraft({ id, message: { text: `Carry out this plan:\n\n${proposal}`, images: [] } })
            setOpened(id)
          }),
        ),
      ),
    )

  return (
    <AskedContext value={asked}>
      <header className="drag flex h-11 shrink-0 items-center gap-2 border-b border-line px-5">
        <ProviderIcon provider={thread.provider} />
        {renaming ? (
          <RenameInput name={thread.title} focusAfter={input} savesOnLeaving onDone={rename} />
        ) : (
          <>
            <h1 className="min-w-8 shrink-[99] truncate font-semibold">{thread.title}</h1>
            <IconButton icon="pencil" label="Rename" onClick={() => setRenaming(true)} />
            {project && (
              <button
                type="button"
                aria-label={`Open the project ${project.name}`}
                title="Open the project"
                className="max-w-40 min-w-0 truncate rounded text-xs text-muted hover:text-text"
                onClick={() => setOpened(project.id)}
              >
                {project.name}
              </button>
            )}
            <ThreadTicket threadId={threadId} />
            {thread.archived && <span className="shrink-0 text-xs text-muted">Archived</span>}
          </>
        )}
        {main && !renaming && (
          <button
            type="button"
            disabled={merging || active || isActive(main.state)}
            title={MERGES}
            className="max-w-56 min-w-16 truncate rounded border border-line px-2 py-0.5 text-xs hover:bg-panel disabled:opacity-40"
            onClick={() => void merge(thread)}
          >
            Merge into {main.title}
          </button>
        )}
        {group && <IconButton icon="columns" label="Compare" onClick={() => compare(threadId)} />}
        <PanelButtons />
      </header>
      <Transcript
        // Where it starts depends on what is in it.
        key={transcript ? 'loaded' : 'loading'}
        controls={controls}
        threadId={threadId}
        items={told}
        working={active}
        worked={thread.worked}
        settled={!active && !isChecking(thread.state)}
        waiting={(approvals?.length ?? 0) > 0 || asking.length > 0 || obstacle !== null || unsent !== null}
        opensAt={opensAt}
        onFound={() => input.current?.focus()}
      >
        {AsyncResult.isFailure(result) && <p className="text-bad">Could not load this chat. Restart the app.</p>}
        {transcript?.approvals.map((approval) => (
          <ApprovalView
            key={approval.id}
            threadId={threadId}
            approval={approval}
            boxOf={thread}
            onAnswer={(answer) => respond(approval.id, answer)}
          />
        ))}
        {aside}
        {obstacle && !unsent && (
          <div data-asks>
            <ObstacleCard
              obstacle={obstacle}
              reason={elsewhere?.content._tag === 'Notice' ? elsewhere.content.text : undefined}
              thread={thread}
              accounts={accounts}
              goesOn={kept?.goesOnBy != null}
              onGoOn={() => void thenFocus(() => send(GO_ON, false))}
              onWait={() => void thenFocus(() => call((client) => client('ContinueAfterLimit', { threadId })))}
              onSwitch={(account, settings) => void thenFocus(() => continueWith(account, settings))}
            />
          </div>
        )}
        {unsent && (
          <div data-asks>
            <button type="button" className={CARD_BUTTON} onClick={() => void thenFocus(sendAgain)}>
              Try again
            </button>
          </div>
        )}
        {!active && !obstacle && !unsent && (
          <NewsButton
            thread={thread}
            items={items}
            className={CARD_BUTTON}
            onSend={() => void thenFocus(() => call((client) => client('SendNews', { threadId })))}
            onGoOn={() => void thenFocus(() => send(GO_ON, false))}
          />
        )}
        {rests && (
          <EndedButton
            thread={thread}
            items={items}
            className={CARD_BUTTON}
            onSend={() => void thenFocus(() => call((client) => client('TellEnded', { threadId })))}
          />
        )}
        {rests && besideSignIn(thread.queue).length === 0 && (
          <FixButton
            thread={thread}
            items={items}
            className={CARD_BUTTON}
            onFix={(fix) => void thenFocus(() => call(fix))}
          />
        )}
        {rests && besideSignIn(thread.queue).length === 0 && (
          <CheckOffer
            thread={thread}
            items={items}
            className={CARD_BUTTON}
            onAnswer={(answer) => void thenFocus(() => call(answer))}
          />
        )}
        {(thread.state._tag === 'Starting' || thread.state._tag === 'Running') && (
          <p role="status" className="text-muted">
            {thread.state._tag === 'Running'
              ? progressOf(thread.provider, thread.state)
              : isRestoring(thread.state)
                ? 'Putting files back…'
                : `Starting ${agent}…`}
            {thread.state._tag === 'Running' && !thread.state.retry && thread.worked && (
              <Since from={thread.worked.from} />
            )}
          </p>
        )}
      </Transcript>
      <Composer
        above={
          <>
            {isPlanAbove && steps.content._tag === 'Plan' && (
              <div className="mx-auto w-full max-w-3xl px-5 pb-2">
                <PlanView id={steps.id} steps={steps.content.steps} revealed={false} />
              </div>
            )}
            {newcomer && (
              <p className="mx-auto w-full max-w-3xl px-5 pb-2 text-xs text-warn">
                Your next message also sends{' '}
                {thread.away[newcomer.id] ? 'what was done meanwhile' : 'this chat’s earlier messages'} to{' '}
                {accountLabel(newcomer, accounts)}.
              </p>
            )}
            {obstacle?._tag !== 'Limit' && <NearLimit thread={thread} />}
            <GoneFolder thread={thread} call={call} />
            {proposal !== null && !active && (
              <div data-asks className="mx-auto flex w-full max-w-3xl items-center gap-2 px-5 pb-2">
                <button type="button" className="rounded bg-accent px-3 py-1 text-bg" onClick={once(build)}>
                  Build it
                </button>
                <button
                  type="button"
                  title="Puts the plan in the message box of a new chat, for any agent"
                  className="rounded border border-line px-3 py-1 hover:bg-panel"
                  onClick={() => void buildElsewhere(proposal)}
                >
                  In a new chat
                </button>
                <span className="text-xs text-muted">or say what to change</span>
              </div>
            )}
            {replies.length > 0 && (
              <section
                data-asks
                data-waiting={REPLIES}
                tabIndex={-1}
                aria-label="Replies"
                className="mx-auto flex w-full max-w-3xl flex-wrap items-center gap-2 px-5 pb-2"
              >
                {/* First, as ⇧Tab from the message box goes to the last one. */}
                <span className="order-last ml-auto flex">
                  <IconButton
                    icon="close"
                    label="Nothing to answer"
                    onClick={() => void thenFocus(() => call((client) => client('LeaveUnanswered', { threadId })))}
                  />
                </span>
                {replies.map(({ label, sends }) => (
                  <button
                    key={label}
                    type="button"
                    title={sends && `Sends “${sends}”`}
                    className={`${CARD_BUTTON} text-left wrap-anywhere`}
                    onClick={once(() => void thenFocus(() => send({ text: sends ?? label, images: [] }, false)))}
                  >
                    {label}
                  </button>
                ))}
                <span className="text-xs text-muted">or say something else</span>
              </section>
            )}
            <HeldBackLine active={active} thread={thread} />
            <MoveLineView active={active} thread={thread} />
            <SecondAnswerLine items={items} thread={thread} />
            <LookoutLine active={active} thread={thread} />
            <FollowUpLine active={active} threadId={threadId} />
            <SideQuestion
              provider={thread.provider}
              questions={questions}
              onSend={(text) => send({ text, images: [] }, false)}
              onClosed={() => input.current?.focus()}
            />
          </>
        }
        input={input}
        stay={stay}
        thread={thread}
        active={active}
        joins={joins}
        printed={transcript?.printed ?? []}
        guess={mayGuess ? thread.guess : null}
        latest={items.findLast(({ content }) => content._tag === 'UserMessage' && content.by === undefined)}
        call={call}
        onSend={sendFromBox}
        list={list}
        onSendLines={sendLines}
        isAnswer={(message) => cardFor(message) !== undefined}
        others={
          group
            ? { label: 'Ask all', title: 'Send to all that are compared', onAsk: (send) => void send(askAll) }
            : !active
              ? {
                  label: 'Compare models…',
                  title: 'Send to several models, and compare',
                  onAsk: (send) => setChoosing(() => send),
                }
              : null
        }
        onStop={() => void call((client) => client('Interrupt', { threadId }))}
        onPlanning={plan}
      >
        <WherePicker
          thread={thread}
          call={call}
          onChange={async (request) => {
            const moveOn = passFocus()
            const done = await save({}, request)
            if (done) moveOn()
            return done
          }}
        />
        <AgentPicker
          thread={thread}
          accounts={accounts}
          disabled={active}
          onChange={configure}
          onPermission={permit}
          onPlan={() => void plan(true)}
        />
        <span className="order-last flex flex-wrap gap-x-3 empty:hidden *:min-h-6">
          <CareSwitches thread={thread} />
        </span>
      </Composer>
      {choosing && (
        <ChooseModels
          thread={thread}
          accounts={accounts}
          onConfigure={configure}
          kind={isTalk ? 'talk' : 'new'}
          onChoose={(others, alone) =>
            void choosing(askOthers((message) => compareWith({ threadId, others, message, alone })))
          }
          onClose={() => setChoosing(null)}
        />
      )}
    </AskedContext>
  )
}
