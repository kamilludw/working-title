import { RegistryContext, useAtomSet, useAtomValue } from '@effect/atom-react'
import { AsyncResult, Atom } from 'effect/reactivity'
import { createContext, type MouseEvent, memo, type ReactNode, type RefCallback, useContext, useMemo } from 'react'
import { flushSync } from 'react-dom'
import { askToFixBug } from '../shared/asks.ts'
import { bugSearchLine } from '../shared/bugSearch.ts'
import { didText } from '../shared/did.ts'
import {
  changeLine,
  type ImageId,
  type Item,
  type ItemId,
  type ItemStatus,
  lineInstead,
  type ThreadId,
  WRONG,
} from '../shared/domain.ts'
import { lookIn } from '../shared/earlierChats.ts'
import { type ExampleRow, nowText, sameText, splitRows } from '../shared/examples.ts'
import { readable } from '../shared/findings.ts'
import { commandsIn } from '../shared/neverRun.ts'
import { sleptText } from '../shared/obstacleText.ts'
import { newestLine, printed } from '../shared/printed.ts'
import { capital, firstWords, kindOf, labelOf, type Sent } from '../shared/sent.ts'
import {
  empty,
  FROM_SUMMARY,
  isWaiting,
  lastPass,
  numbered,
  reviewedText,
  thrownAwayText,
} from '../shared/transcript.ts'
import { progressOf } from '../shared/workflow.ts'
import { AgentText, BUTTON, FindingsCard } from './AgentText.tsx'
import { timeOf } from './ages.ts'
import { transcriptAtom, workspaceAtom } from './backend.ts'
import { CodeBlock } from './CodeBlock.tsx'
import { WithCommits } from './CommitLink.tsx'
import { CopyButton } from './CopyButton.tsx'
import { useCall } from './call.ts'
import { FileDiff } from './Diff.tsx'
import { ShortPaths } from './files/FileLink.tsx'
import { lengthOf, MINUTE } from './finish.ts'
import { Icon, IconButton } from './Icon.tsx'
import { InlineCode } from './InlineCode.tsx'
import { LookBackLine, WithPlace } from './LookBack.tsx'
import { MessageActions } from './MessageActions.tsx'
import { NeverRunHere, neverRunFromAtom } from './NeverRun.tsx'
import { nowAtom, todayAtom } from './now.ts'
import { OnceMoreHere, onceMoreAtom } from './OnceMore.tsx'
import { useOpen } from './opened.ts'
import { partsOf, startOf } from './ownText.ts'
import { PassOn } from './PassOn.tsx'
import { LastPicture, Picture } from './Picture.tsx'
import { PlanView } from './PlanView.tsx'
import { Prose } from './Prose.tsx'
import { ReplyContext } from './RunLink.tsx'
import { lineOf, onlyStep, type Row, summaryOf } from './rows.ts'
import { MaybeShort } from './ShortAnswer.tsx'
import { Sourced } from './Sourced.tsx'
import { StayContext } from './stay.ts'
import { useTicketAddress } from './TicketLink.tsx'
import { useHandToChat } from './useGit.ts'
import { useIsOver } from './useIsOver.ts'
import { WorkflowBody } from './WorkflowBody.tsx'

const STATUS: Record<ItemStatus, string | null> = {
  running: 'running',
  completed: null,
  failed: 'failed',
  declined: 'declined',
  interrupted: 'stopped',
}

/** The steps that wait for the user's permission. */
export const AskedContext = createContext<ReadonlyArray<ItemId>>([])

/** Goes back to what the agent knew before the chat went on from a summary, if this item says that it did. */
const TakeWhole = (props: { readonly threadId: ThreadId; readonly itemId: ItemId; readonly working: boolean }) => {
  const { itemId, threadId, working } = props
  const call = useCall()
  const { threads } = AsyncResult.getOrElse(useAtomValue(workspaceAtom), () => ({ threads: [] }))
  const thread = threads.find(({ id }) => id === threadId)
  const whole = thread?.wholes?.find(({ item }) => item === itemId)
  // After another agent's turn, its own conversation only comes back with the next message.
  if (!whole || whole.account !== thread?.account || whole.account !== thread.providerThreadOf) return null
  return (
    <button
      type="button"
      data-repeated
      disabled={working}
      className={`${BUTTON} my-1 disabled:opacity-40`}
      onClick={() => void call((client) => client('TakeWhole', { threadId, itemId }))}
    >
      Use the whole conversation
    </button>
  )
}

/** One line that opens. What is in it only exists while it is open: a long chat has megabytes of output. */
const Details = (props: {
  readonly summary: ReactNode
  readonly status?: ItemStatus
  /** Says more than the word for the status. */
  readonly outcome?: string | undefined
  /** What it shows: one item, or several that each open by themselves. */
  readonly of: ReadonlyArray<ItemId>
  readonly revealed: boolean
  readonly className: string
  /** At the end of the line, while that is closed. */
  readonly picture?: ReactNode
  readonly children: ReactNode
}) => {
  const [open, toggle] = useOpen(props.of, props.revealed)
  const stay = useContext(StayContext)
  const asked = useContext(AskedContext)
  const isWaiting = props.status === 'running' && props.of.some((id) => asked.includes(id))
  const status = isWaiting ? 'waiting' : (props.outcome ?? (props.status && STATUS[props.status]))
  const colour = isWaiting ? 'text-warn' : props.status === 'failed' ? 'text-bad' : 'text-muted'
  return (
    <details className="rounded-lg border border-line" open={open}>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: a summary is a button, also for the keyboard. */}
      <summary
        className="flex cursor-pointer items-center gap-2 px-3 py-1.5 text-xs"
        // Not `onToggle`: that comes later, and also when it is drawn open.
        onClick={(event) => {
          event.preventDefault()
          stay(!open)
          flushSync(() => toggle(!open))
        }}
      >
        <Icon name="chevron" className={`text-muted ${open ? 'rotate-90' : ''}`} />
        {props.summary}
        {/* The app's word, which the search in a chat must not find. So are the others with this mark. */}
        {status && (
          <span data-repeated className={colour}>
            {status}
          </span>
        )}
        {!open && props.picture}
      </summary>
      {open && <div className={`border-t border-line ${props.className}`}>{props.children}</div>}
    </details>
  )
}

/** What a change does, by examples: what they gave before and give now. Those that stayed the same only count. */
const ExamplesTable = (props: {
  readonly id: ItemId
  readonly rows: ReadonlyArray<ExampleRow>
  readonly revealed: boolean
}) => {
  const { changed, same } = splitRows(props.rows)
  return (
    <section aria-label="Before and now" className="space-y-2">
      {changed.length > 0 && (
        <table className="w-full text-left [&_td]:py-1 [&_td]:pr-4 [&_td]:align-top [&_td]:wrap-anywhere [&_th]:pr-4 [&_th]:pb-1 [&_th]:font-normal">
          <thead data-repeated className="text-muted">
            <tr>
              <th className="w-1/2">Example</th>
              <th>Before</th>
              <th>Now</th>
            </tr>
          </thead>
          <tbody className="border-t border-line tabular-nums">
            {changed.map((row, at) => (
              <tr key={at} className="border-b border-line">
                <td>{row.label}</td>
                <td className="text-muted">{row.before}</td>
                <td className={typeof row.now === 'string' ? '' : 'text-bad'}>{nowText(row)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {same.length > 0 && (
        <Details
          of={[props.id]}
          revealed={props.revealed}
          className="px-3 py-2"
          summary={
            <span data-repeated className="text-muted">
              {sameText({ changed, same })}
            </span>
          }
        >
          <dl className="space-y-1">
            {same.map(({ before, label }, at) => (
              <div key={at} className="flex gap-4 wrap-anywhere">
                <dt className="flex-1">{label}</dt>
                <dd className="flex-1 text-muted tabular-nums">{before}</dd>
              </div>
            ))}
          </dl>
        </Details>
      )}
    </section>
  )
}

/** The name of a step leaves room for what it does now. */
const nameLook = (hasNow: boolean) => (hasNow ? 'max-w-1/2 shrink-0 truncate' : 'flex-1 truncate')
/** `repeated` when what it opens has the same text. */
const Code = (props: { readonly children: ReactNode; readonly repeated?: boolean; readonly hasNow?: boolean }) => (
  <code data-repeated={props.repeated} className={`${nameLook(props.hasNow === true)} font-mono`}>
    {props.children}
  </code>
)

/** What a step does now, beside its name. What it opens says it too. */
const Now = ({ children }: { readonly children: string }) => (
  <code data-repeated className="flex-1 truncate font-mono text-muted">
    <ShortPaths>{children}</ShortPaths>
  </code>
)

type Step = Extract<Item['content'], { _tag: 'Command' | 'Tool' }>
const StepLine = ({ content, hasNow = false }: { readonly content: Step; readonly hasNow?: boolean }) => {
  const look = lookIn(content)
  if (look) return <LookBackLine look={look} />
  return content._tag === 'Command' ? (
    // What the agent says of it looks other than the command itself, and is nowhere in what it opens.
    content.says ? (
      <span className={nameLook(hasNow)}>{content.says}</span>
    ) : (
      <Code repeated hasNow={hasNow}>
        {content.command}
      </Code>
    )
  ) : (
    <Code>
      <ShortPaths>{content.name}</ShortPaths>
    </Code>
  )
}

/** A quick command would only flicker. */
const LONG = 3_000
/** The line of a command, with the newest that it printed while it runs. */
const CommandLine = (props: { readonly item: Item; readonly content: Extract<Step, { _tag: 'Command' }> }) => {
  const { content, item } = props
  const isLong = useIsOver(item.at === undefined ? null : item.at + LONG)
  const now = item.status === 'running' && isLong ? newestLine(content.output) : ''
  return (
    <>
      <StepLine content={content} hasNow={now !== ''} />
      {now !== '' && <Now>{now}</Now>}
    </>
  )
}

const Output = ({ children }: { readonly children: string }) => (
  <pre className="max-h-96 overflow-auto font-mono text-xs wrap-normal whitespace-pre-wrap">{printed(children)}</pre>
)

/** What the user wrote, with only its start in sight when it is long. */
const OwnText = (props: { readonly id: ItemId; readonly text: string; readonly revealed: boolean }) => {
  const parts = useMemo(() => partsOf(props.text), [props.text])
  const start = useMemo(() => startOf(parts), [parts])
  const [open, toggle] = useOpen([props.id], props.revealed)
  const stay = useContext(StayContext)
  return (
    <>
      {(open ? parts : (start ?? parts)).map((part, at) =>
        part._tag === 'Text' ? (
          <p key={at} className="whitespace-pre-wrap">
            {part.text}
          </p>
        ) : (
          <div key={at} className="prose">
            <CodeBlock {...part} />
          </div>
        ),
      )}
      {start && (
        <button
          type="button"
          // The app's word, which the search in a chat must not find.
          data-repeated
          aria-expanded={open}
          className="block text-xs text-muted hover:text-text"
          onClick={({ currentTarget }) => {
            stay(!open)
            flushSync(() => toggle(!open))
            // What went was above the button, so the reply after it would be in its place.
            if (open) currentTarget.closest('[data-item]')?.scrollIntoView({ block: 'nearest' })
          }}
        >
          {open ? 'Show less' : 'Show all'}
        </button>
      )}
    </>
  )
}

const Pictures = (props: { readonly threadId: ThreadId; readonly ids: ReadonlyArray<ImageId> }) => (
  <div className="flex flex-wrap gap-2">
    {props.ids.map((id) => (
      <Picture key={id} threadId={props.threadId} id={id} className="h-32 min-w-16 max-w-60" />
    ))}
  </div>
)

/**
 * While the pointer is on what was said, or always when that came late. Follows the date by itself: the memo of a row
 * would leave it as it was.
 */
const Time = ({ at, late }: { readonly at: number; readonly late: boolean }) => (
  <time
    dateTime={new Date(at).toISOString()}
    className={`pointer-events-none absolute right-0 select-none bottom-full text-[10px] leading-4 text-muted ${late ? '' : 'opacity-0 group-hover:opacity-100'}`}
  >
    {timeOf(at, useAtomValue(todayAtom))}
  </time>
)

const CopyReply = (props: { readonly text: string }) => (
  <CopyButton label="Copy text" text={props.text} formatting={{ ticketAddress: useTicketAddress() }} />
)

/** Something that was said, with when that was while the pointer is on it. `reply` can be copied, and passed on to another chat. */
const Said = (props: {
  readonly item: Item
  readonly late?: boolean
  readonly reply?: { readonly text: string; readonly from: ThreadId }
  readonly children: ReactNode
}) => (
  <div className="group relative">
    {/* At the end of the first line, with the text around it. */}
    {props.reply && props.reply.text !== '' && (
      <span className="float-right -my-0.5 ml-2 flex opacity-75 hover:opacity-100 has-focus-visible:opacity-100">
        <CopyReply text={props.reply.text} />
        <PassOn {...props.reply} />
      </span>
    )}
    {props.children}
    {props.item.at !== undefined && <Time at={props.item.at} late={props.late === true} />}
  </div>
)

/** What came of the search for a bug once a long run was over. */
const BugSearchView = (props: {
  readonly item: Item
  readonly content: Extract<Item['content'], { _tag: 'BugSearch' }>
  readonly revealed: boolean
  readonly threadId: ThreadId
}) => {
  const { content, item, revealed, threadId } = props
  const { find } = content
  const call = useCall()
  const hand = useHandToChat()
  if (find === null)
    return (
      <div className="flex items-center gap-2">
        <p data-repeated className="text-muted">
          {bugSearchLine(content, item.status)}
        </p>
        {item.status === 'running' && (
          <IconButton
            icon="stop"
            label="Stop looking for a bug"
            onClick={() => void call((client) => client('StopSearch', { threadId }))}
          />
        )}
      </div>
    )
  const { changes, line, should, why } = find
  return (
    <section aria-label="Found a bug" className="overflow-hidden rounded-lg border border-line">
      <div className="flex min-h-9 flex-wrap items-center gap-2 px-3 py-1.5">
        <Icon name="review" className="text-muted" />
        <span data-repeated className="flex-1">
          Found a bug in what changed
        </span>
        <button type="button" className={BUTTON} onClick={() => hand(threadId, askToFixBug(find))}>
          Fix it
        </button>
      </div>
      <div className="space-y-2 border-t border-line px-3 py-2 wrap-anywhere">
        <p>
          <InlineCode text={line} />
        </p>
        <p className="text-muted">
          <span data-repeated>Should be: </span>
          <InlineCode text={should} />
        </p>
        <p className="text-muted">
          <span data-repeated>Because: </span>
          <InlineCode text={why} />
        </p>
        <Details
          of={[item.id]}
          revealed={revealed}
          className="space-y-3 px-3 py-2"
          summary={
            <>
              <span data-repeated className="flex-1">
                The test and a possible fix
              </span>
              <span data-repeated className="text-muted">
                {changes.length} files
              </span>
            </>
          }
        >
          {changes.map((change) => (
            <FileDiff key={change.path} change={change} written={null} />
          ))}
        </Details>
      </div>
    </section>
  )
}

const lastPassAtom = Atom.family((id: ThreadId) =>
  Atom.make((get) => {
    const { items } = AsyncResult.getOrElse(get(transcriptAtom(id)), () => empty)
    const { threads } = AsyncResult.getOrElse(get(workspaceAtom), () => ({ threads: [] }))
    return lastPass(items, threads.find((thread) => thread.id === id)?.cameAfter ?? null)
  }),
)
/** Below a check that failed: when it last passed, and the way back there. */
const LastPass = (props: { readonly threadId: ThreadId; readonly check: ItemId; readonly working: boolean }) => {
  const { check, threadId, working } = props
  const today = useAtomValue(todayAtom)
  const last = useAtomValue(lastPassAtom(threadId))
  if (last?.check !== check) return null
  return (
    <div data-repeated className="flex flex-wrap items-center gap-1 pl-3 text-muted">
      <p>Passed last at {timeOf(last.at, today)}</p>
      <MessageActions
        threadId={threadId}
        itemId={last.next}
        message={null}
        working={working}
        label="Put the files back to how they were then"
      />
    </div>
  )
}

/** The project's check command after a turn. */
const CheckView = (props: {
  readonly item: Item
  readonly content: Extract<Item['content'], { _tag: 'Check' }>
  readonly revealed: boolean
  readonly threadId: ThreadId
  readonly working: boolean
}) => {
  const { content, item, revealed, threadId, working } = props
  const call = useCall()
  return (
    <>
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <Details
            status={item.status}
            of={[item.id]}
            revealed={revealed}
            className="px-3 py-2"
            summary={
              <>
                <span data-repeated className="shrink-0 text-muted">
                  Check
                </span>
                <Code repeated>{content.command}</Code>
                {item.status === 'completed' && (
                  <span data-repeated className="text-good">
                    passed
                  </span>
                )}
                {isWaiting(content.output) && (
                  <span data-repeated className="shrink-0 text-muted">
                    {content.output}
                  </span>
                )}
              </>
            }
          >
            <Output>{`$ ${content.command}\n${content.output}`}</Output>
          </Details>
        </div>
        {item.status === 'running' && (
          <IconButton
            icon="stop"
            label="Stop the check"
            onClick={() => void call((client) => client('StopCheck', { threadId }))}
          />
        )}
      </div>
      {item.status === 'failed' && <LastPass threadId={threadId} check={item.id} working={working} />}
    </>
  )
}

/** What other people got in the user's name. As plain text: a link in it could say something else than where it leads. */
const SentView = (props: { readonly id: ItemId; readonly sent: Sent; readonly revealed: boolean }) => {
  const { id, revealed, sent } = props
  const { on, text, title, url } = sent
  return (
    <div className="flex items-start gap-2">
      <div className="min-w-0 flex-1">
        <Details
          of={[id]}
          revealed={revealed}
          className="space-y-2 px-3 py-2 wrap-anywhere"
          summary={
            <>
              <span className="max-w-1/2 shrink-0 truncate text-muted">
                <span data-repeated>{kindOf(sent)}</span> {on}
              </span>
              <span data-repeated={title === undefined} className="flex-1 truncate">
                {firstWords(sent)}
              </span>
            </>
          }
        >
          {text !== '' && <p className="whitespace-pre-wrap">{text}</p>}
          {url !== undefined && (
            <a className="block text-xs text-accent" href={url} target="_blank" rel="noreferrer">
              {url}
            </a>
          )}
        </Details>
      </div>
      {url !== undefined && (
        <IconButton icon="external" label={`Open: ${labelOf(sent)}`} onClick={() => window.open(url)} />
      )}
    </div>
  )
}

/** What the agent has started, with a Stop of its own: the chat's would end the reply too. */
const WithStop = (props: {
  readonly threadId: ThreadId
  readonly label: string
  /** Only there while it runs. */
  readonly task: string | undefined
  readonly children: ReactNode
}) => {
  const { children, label, task, threadId } = props
  const call = useCall()
  return (
    <div className="flex items-start gap-2">
      <div className="min-w-0 flex-1">{children}</div>
      {task !== undefined && (
        <IconButton
          icon="stop"
          label={label}
          onClick={() => void call((client) => client('StopTask', { threadId, id: task }))}
        />
      )}
    </div>
  )
}

/** Its model when that isn't the chat's, and how long it has been at work. */
const SubagentFacts = (props: { readonly model: string | undefined; readonly since: number | undefined }) => {
  const { model, since } = props
  const now = useAtomValue(nowAtom)
  const taken = now - (since ?? now)
  const facts = [model, taken >= MINUTE && lengthOf(taken)].filter(Boolean)
  return (
    facts.length > 0 && (
      <span data-repeated className="shrink-0 text-muted tabular-nums">
        {facts.join(' · ')}
      </span>
    )
  )
}

const ItemView = ({
  item,
  late,
  looked,
  revealed,
  threadId,
  working,
}: {
  readonly item: Item
  readonly late: boolean
  readonly looked: number
  readonly revealed: boolean
  readonly threadId: ThreadId
  readonly working: boolean
}) => {
  const { content, status } = item
  const details = { status, of: [item.id], revealed, className: 'space-y-3 px-3 py-2' }
  switch (content._tag) {
    case 'UserMessage':
      if (content.by !== undefined || content.ran)
        return (
          <div className="group relative flex flex-wrap items-start gap-1">
            {item.at !== undefined && <Time at={item.at} late={late} />}
            <div className="min-w-0 flex-1">
              <Details
                of={[item.id]}
                revealed={revealed}
                className="px-3 py-2"
                summary={
                  content.ran ? (
                    <>
                      <span data-repeated className="shrink-0">
                        You ran
                      </span>
                      <Code repeated>{content.ran.command}</Code>
                      {content.ran.code !== 0 && (
                        <span data-repeated className="shrink-0 text-bad">
                          failed
                        </span>
                      )}
                    </>
                  ) : (
                    <span data-repeated>{lineInstead(content, status)}</span>
                  )
                }
              >
                <Output>{content.text}</Output>
              </Details>
            </div>
            <MessageActions threadId={threadId} itemId={item.id} message={null} working={working} />
          </div>
        )
      return (
        <Said item={item} late={late}>
          <div className="flex flex-row-reverse flex-wrap items-center gap-x-1 gap-y-2">
            <div className="w-fit max-w-[85%] space-y-2 rounded-lg bg-panel px-3 py-2">
              {content.images && <Pictures threadId={threadId} ids={content.images} />}
              {content.text !== '' && <OwnText id={item.id} text={content.text} revealed={revealed} />}
            </div>
            <MessageActions
              threadId={threadId}
              itemId={item.id}
              message={{ text: content.text, images: content.images ?? [] }}
              working={working}
              during={content.during}
            />
          </div>
        </Said>
      )
    case 'AgentMessage':
      return (
        <MaybeShort threadId={threadId} itemId={item.id} text={content.text} looked={revealed ? looked : null}>
          {(text) => (
            <Said item={item} reply={{ text: readable(text), from: threadId }}>
              <ReplyContext value={threadId}>
                <Sourced threadId={threadId} answer={item.id}>
                  <WithCommits text={content.text} status={status}>
                    <AgentText threadId={threadId} itemId={item.id} status={status} text={text} />
                  </WithCommits>
                </Sourced>
              </ReplyContext>
            </Said>
          )}
        </MaybeShort>
      )
    case 'Reasoning':
      return (
        <Details
          {...details}
          status={status === 'running' ? 'completed' : status}
          className="px-3 py-2 text-muted"
          summary={
            <span data-repeated className="flex-1 truncate text-muted">
              <span className="mr-2 text-text">{status === 'running' ? 'Thinking' : 'Thought'}</span>
              {lineOf(content.text, status)}
            </span>
          }
        >
          <Prose keepsLines text={content.text} />
        </Details>
      )
    case 'Plan':
      return <PlanView id={item.id} steps={content.steps} revealed={revealed} />
    case 'Proposal':
      return (
        <section aria-label="Proposed plan" className="rounded-lg border border-line px-4 py-3">
          <Said item={item} reply={{ text: content.text, from: threadId }}>
            <Sourced threadId={threadId} answer={item.id}>
              <WithCommits text={content.text} status={status}>
                <Prose keepsLines marksFigures text={content.text} />
              </WithCommits>
            </Sourced>
          </Said>
        </section>
      )
    case 'Answers':
      return (
        <dl className="space-y-1">
          {content.answers.map(({ answer, question }) => (
            <div key={question}>
              <dt className="text-muted">
                <InlineCode text={question} />
              </dt>
              <dd className={answer === null ? 'text-muted' : ''}>
                {answer === null ? <span data-repeated>Skipped</span> : <InlineCode text={answer} />}
              </dd>
            </div>
          ))}
        </dl>
      )
    case 'Findings':
      return <FindingsCard threadId={threadId} itemId={item.id} findings={content.findings} />
    case 'LeftOut':
      return (
        <div className="space-y-1">
          <p data-repeated className="text-muted">
            Not in the reply
          </p>
          <Prose text={numbered(content.lines)} />
        </div>
      )
    case 'Examples':
      return <ExamplesTable id={item.id} rows={content.rows} revealed={revealed} />
    case 'Notice': {
      const text = content.summary ? (
        <Details {...details} summary={<span className="flex-1 text-muted">{content.text}</span>}>
          {content.summary.keptLast && (
            <p data-repeated className="text-muted">
              Claude also keeps the last messages before this, word for word.
            </p>
          )}
          <Prose keepsLines text={content.summary.text} />
        </Details>
      ) : (
        <p className={`whitespace-pre-wrap ${status === 'failed' && !content.obstacle ? 'text-bad' : 'text-muted'}`}>
          {content.text}
        </p>
      )
      if (content.chat) return <WithPlace place={{ threadId: content.chat, itemId: null }}>{text}</WithPlace>
      if (!content.text.startsWith(FROM_SUMMARY)) return text
      return (
        <div className="flex flex-wrap items-start gap-2">
          <div className="min-w-0 flex-1 basis-60">{text}</div>
          <TakeWhole threadId={threadId} itemId={item.id} working={working} />
        </div>
      )
    }
    case 'BugSearch':
      return <BugSearchView item={item} content={content} revealed={revealed} threadId={threadId} />
    case 'Reviewed':
      return (
        <WithPlace place={{ threadId: content.chat, itemId: null }}>
          <p className="text-muted">{reviewedText(content, status)}</p>
        </WithPlace>
      )
    case 'Slept':
      return <p className="text-muted">{sleptText(content)}</p>
    case 'Sent':
      return <SentView id={item.id} sent={content} revealed={revealed} />
    case 'Did':
      return (
        <p className="wrap-anywhere text-muted">
          <ShortPaths>{capital(didText(content))}</ShortPaths>
        </p>
      )
    case 'ThrownAway':
      return (
        <div className="flex flex-wrap items-center gap-1 text-muted">
          <p title={content.paths.join('\n')}>{thrownAwayText(content)}</p>
          <MessageActions
            threadId={threadId}
            itemId={item.id}
            message={null}
            working={working}
            only={`As before “${content.command}”:`}
          />
        </div>
      )
    case 'FilesRestored':
      return (
        <div className="flex flex-wrap items-center gap-1 text-muted">
          <p title={content.changes.map(({ path }) => path).join('\n')}>
            <span data-repeated>
              Put {content.changes.length === 1 ? '1 file' : `${content.changes.length} files`}{' '}
              {content.to === null ? 'back again' : 'back as before “'}
            </span>
            {content.to !== null && (
              <>
                {content.to}
                <span data-repeated>”</span>
              </>
            )}
          </p>
          <MessageActions
            threadId={threadId}
            itemId={item.id}
            message={null}
            working={working}
            only={content.thrownAway && 'As before that:'}
          />
        </div>
      )
    case 'Merged': {
      const { changes, with: model } = content
      return (
        <div className="flex flex-wrap items-center gap-1 text-muted">
          <p title={changes.map(({ path }) => path).join('\n')}>
            Merged from the fork with {model}
            {changes.length > 0 && `, ${changes.length === 1 ? '1 file' : `${changes.length} files`}`}
          </p>
          {changes.length > 0 && (
            <MessageActions threadId={threadId} itemId={item.id} message={null} working={working} />
          )}
        </div>
      )
    }
    case 'Check':
      return <CheckView item={item} content={content} revealed={revealed} threadId={threadId} working={working} />
    case 'Command':
      return (
        <Details
          {...details}
          outcome={content.wrong && WRONG[content.wrong]}
          summary={<CommandLine item={item} content={content} />}
        >
          <Output>{`$ ${content.command}\n${content.output}`}</Output>
        </Details>
      )
    case 'FileChange':
      return (
        <Details
          {...details}
          summary={
            <Code repeated>
              <ShortPaths>{changeLine(status, content.changes)}</ShortPaths>
            </Code>
          }
        >
          {content.changes.map((change, index) => (
            <FileDiff
              key={change.path}
              change={change}
              written={status === 'completed' ? { threadId, itemId: item.id, index } : null}
            />
          ))}
        </Details>
      )
    case 'Subagent': {
      const { model, name, prompt, result, since = item.at, steps, task } = content
      const isRunning = status === 'running'
      const now = isRunning ? steps.at(-1) : undefined
      return (
        <WithStop threadId={threadId} label="Stop the subagent" task={task}>
          <Details
            {...details}
            summary={
              <>
                <span data-repeated className="shrink-0 text-muted">
                  Subagent
                </span>
                <span className={nameLook(Boolean(now))}>{name}</span>
                <SubagentFacts model={model} since={isRunning ? since : undefined} />
                {now && <Now>{now}</Now>}
              </>
            }
          >
            {prompt && <p className="max-h-40 overflow-auto text-xs whitespace-pre-wrap text-muted">{prompt}</p>}
            {steps.length > 0 && <Output>{steps.join('\n')}</Output>}
            {result && <Prose keepsLines text={result} />}
          </Details>
        </WithStop>
      )
    }
    case 'Workflow':
      return (
        <WithStop threadId={threadId} label="Stop the workflow" task={content.task}>
          <Details
            {...details}
            className="px-3 py-2"
            summary={
              <>
                <span data-repeated className="shrink-0 text-muted">
                  Workflow
                </span>
                <span className={nameLook(true)}>{content.name}</span>
                <span data-repeated className="flex-1 truncate text-muted tabular-nums">
                  {progressOf(content, status)}
                </span>
              </>
            }
          >
            <WorkflowBody {...content} />
          </Details>
        </WithStop>
      )
    case 'Tool': {
      const look = lookIn(content)
      const step = (
        <Details
          {...details}
          summary={<StepLine content={content} />}
          picture={<LastPicture threadId={threadId} items={[item]} />}
        >
          {content.input && <Output>{content.input}</Output>}
          {content.output && <Output>{content.output}</Output>}
          {content.images && <Pictures threadId={threadId} ids={content.images} />}
        </Details>
      )
      return look?._tag === 'Place' ? <WithPlace place={look.place}>{step}</WithPlace> : step
    }
  }
}

/** Whether Claude called a tool for it, which is where it can be put back to. */
const isClaudes = ({ content }: Item) => /^(Command|FileChange|Tool|Subagent)$/.test(content._tag)

/** Memoised: while one item streams, the rest of the transcript keeps its identity and skips rendering. */
export const RowView = memo(
  ({
    keep,
    late,
    looked,
    revealed,
    row: { items },
    threadId,
    working,
  }: {
    readonly row: Row
    readonly threadId: ThreadId
    readonly working: boolean
    /** Whether it comes long after what is above it. */
    readonly late: boolean
    /** The item in it that has to be in sight, also when it is folded away. */
    readonly revealed: string | null
    /** Goes up with each search that leads there, also to the same item. */
    readonly looked: number
    /** Told of the element of each item. */
    readonly keep: RefCallback<HTMLElement>
  }) => {
    const setNeverRun = useAtomSet(neverRunFromAtom(threadId))
    const askAgain = useAtomSet(onceMoreAtom(threadId))
    const registry = useContext(RegistryContext)
    const step = onlyStep(items)
    const offerChoices = async (event: MouseEvent) => {
      const summary = event.target instanceof Element && event.target.closest('summary')
      if (!summary) return
      const id = summary.closest('[data-item]')?.getAttribute('data-item') ?? step?.id
      const item = items.find((item) => item.id === id)
      if (!item) return
      const commands = item.content._tag === 'Command' ? commandsIn(item.content.command) : []
      const workspace = AsyncResult.getOrElse(registry.get(workspaceAtom), () => null)
      const thread = workspace?.threads.find(({ id }) => id === threadId)
      const canAsk = thread?.provider === 'claude' && isClaudes(item)
      const choices = [...commands.map((never) => ({ never })), ...(canAsk ? (['again'] as const) : [])]
      if (choices.length === 0) return
      event.preventDefault()
      const selection = getSelection()
      const selected = selection?.containsNode(summary, true) ? selection.toString().trim() : ''
      const choice = await window.bridge.stepMenu(choices, selected)
      if (choice === 'again') askAgain(item.id)
      else if (choice !== null) setNeverRun({ step: item.id, command: choice.never })
    }
    const views = items.map((item) => (
      <div key={item.id} ref={keep} data-item={item.id}>
        <ItemView
          item={item}
          threadId={threadId}
          revealed={revealed === item.id}
          looked={looked}
          working={working}
          late={late}
        />
      </div>
    ))
    return (
      // biome-ignore lint/a11y/noStaticElementInteractions: the summaries in it are buttons, also for the keyboard.
      <div onContextMenu={(event) => void offerChoices(event)}>
        {items.length === 1 ? (
          views
        ) : (
          <Details
            summary={step ? <StepLine content={step.content} /> : summaryOf(items)}
            of={items.map(({ id }) => id)}
            revealed={revealed !== null}
            className="space-y-2 p-2"
            picture={<LastPicture threadId={threadId} items={items} />}
          >
            {views}
          </Details>
        )}
        <NeverRunHere steps={items.map(({ id }) => id)} threadId={threadId} />
        <OnceMoreHere
          steps={items.map(({ id }) => id)}
          threadId={threadId}
          show={(item) => (
            <ItemView item={item} threadId={threadId} revealed={false} looked={0} working={working} late={false} />
          )}
        />
      </div>
    )
  },
  (before, now) =>
    before.revealed === now.revealed &&
    before.looked === now.looked &&
    before.working === now.working &&
    before.late === now.late &&
    before.row.items.length === now.row.items.length &&
    before.row.items.every((item, at) => item === now.row.items[at]),
)
