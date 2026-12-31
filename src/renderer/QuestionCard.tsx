import { RegistryContext, useAtom, useAtomSet } from '@effect/atom-react'
import { Atom } from 'effect/reactivity'
import { Fragment, useContext, useEffect, useState } from 'react'
import { type Answer, type Approval, type ApprovalId, askedBy, type Question, type ThreadId } from '../shared/domain.ts'
import { momentOf } from '../shared/obstacleText.ts'
import { answersAsText } from '../shared/openQuestions.ts'
import { useCall } from './call.ts'
import { InlineCode } from './InlineCode.tsx'
import { once } from './once.ts'
import { saved } from './saved.ts'

interface Choice {
  readonly labels: ReadonlyArray<string>
  /** What the user wrote, and whether that counts. */
  readonly own: string
  readonly isOwn: boolean
}
const NOTHING: Choice = { labels: [], own: '', isOwn: false }

type Choices = Readonly<Record<string, Choice>>
const NONE: Choices = {}
/** What is chosen and not yet sent in a chat, kept as its message is. */
const choicesAtom = Atom.family((threadId: ThreadId) => saved(`answers-${threadId}`, NONE))
/** The same for passwords, which are never written to the disk. */
const secretsAtom = Atom.family((_: ThreadId) => Atom.make(NONE).pipe(Atom.keepAlive))
/** What the user has yet to send in place of an agent's text to others, by request. Those have ids of their own. */
export const rewritesAtom = Atom.family((threadId: ThreadId) =>
  saved<Readonly<Partial<Record<ApprovalId, string>>>>(`rewrites-${threadId}`, {}),
)
/** For when nothing is asked any more: an agent that stops takes its questions along. */
export const useForgetChoices = (threadId: ThreadId, asksNothing: boolean) => {
  const setChoices = useAtomSet(choicesAtom(threadId))
  const setSecrets = useAtomSet(secretsAtom(threadId))
  const setRewrites = useAtomSet(rewritesAtom(threadId))
  useEffect(() => {
    if (!asksNothing) return
    setRewrites({})
    setChoices(NONE)
    setSecrets(NONE)
  }, [asksNothing, setChoices, setRewrites, setSecrets])
}

type Card = Extract<Approval, { _tag: 'Questions' }>
/**
 * By what is asked, as agents count their questions from 0, and again in each session. More questions can join the first
 * one, and must not empty the card.
 */
const keyOf = ({ id, questions }: Card) => JSON.stringify([id, questions[0]])
const without = (choices: Choices, card: Card) =>
  Object.fromEntries(Object.entries(choices).filter(([key]) => !key.startsWith(keyOf(card))))

const answersOf = ({ isOwn, labels, own }: Choice) => [...labels, ...(isOwn && own.trim() !== '' ? [own.trim()] : [])]

const LONGEST_PREVIEW = 10_000
/** Without the fence around it, if all of it is one block of code. */
const sketchIn = (preview: string) => {
  const [, inside = preview] = /^\s*```[^\n]*\n((?:(?!```)[\s\S])*)\n\s*```\s*$/.exec(preview) ?? []
  return inside.length > LONGEST_PREVIEW ? `${inside.slice(0, LONGEST_PREVIEW)}…` : inside
}

const ROW = 'flex items-start gap-2 rounded px-2 py-1 hover:bg-panel has-checked:bg-panel'

const QuestionField = (props: {
  readonly name: string
  readonly question: Question
  readonly choice: Choice
  readonly onChange: (choice: Choice) => void
}) => {
  const { choice, name, question } = props
  const { many, options, text } = question
  const type = many ? 'checkbox' : 'radio'
  const toggle = (label: string, on: boolean) => {
    if (!many) return props.onChange({ ...choice, labels: [label], isOwn: false })
    // In the order they were offered.
    const labels = options
      .map((option) => option.label)
      .filter((other) => (other === label ? on : choice.labels.includes(other)))
    props.onChange({ ...choice, labels })
  }
  const setOwn = (isOwn: boolean, own = choice.own) =>
    props.onChange({ labels: isOwn && !many ? [] : choice.labels, own, isOwn })
  return (
    <fieldset className="min-w-0 space-y-1">
      <legend className="pb-1 font-semibold">
        <InlineCode text={text} />
      </legend>
      {options.map(({ description, label, preview }) => (
        <Fragment key={label}>
          <label className={ROW}>
            <input
              type={type}
              name={name}
              className="mt-1 accent-accent"
              checked={choice.labels.includes(label)}
              onChange={({ target }) => toggle(label, target.checked)}
            />
            <span>
              <InlineCode text={label} />
              {description && (
                <span className="block text-xs text-muted">
                  <InlineCode text={description} />
                </span>
              )}
            </span>
          </label>
          {/* Not wrapped, or a sketch would fall apart. */}
          {preview && (
            <pre className="mx-2 max-h-80 overflow-auto rounded border border-line p-2 font-mono text-xs">
              {sketchIn(preview)}
            </pre>
          )}
        </Fragment>
      ))}
      {question.open && (
        <div className={ROW}>
          {options.length > 0 && (
            <input
              type={type}
              name={name}
              aria-label="Something else"
              className="mt-1.5 accent-accent"
              checked={choice.isOwn}
              onChange={({ target }) => setOwn(target.checked)}
            />
          )}
          <input
            type={question.secret ? 'password' : 'text'}
            aria-label={text}
            placeholder={options.length > 0 ? 'Something else' : undefined}
            className="min-w-0 flex-1 rounded border border-line bg-bg px-2 py-0.5"
            value={choice.own}
            onChange={({ target }) => setOwn(target.value !== '', target.value)}
          />
        </div>
      )}
    </fieldset>
  )
}

/** For what the user clicks and types in: keeps a card that would not wait for ever. */
export const useStay = (threadId: ThreadId, approvals: ReadonlyArray<Approval>) => {
  const call = useCall()
  const timed = approvals.find((it) => it._tag === 'Questions' && it.clock !== undefined)
  if (!timed) return {}
  const stay = () => void call((client) => client('Stay', { threadId, approvalId: timed.id }))
  return { onPointerDownCapture: stay, onInputCapture: stay }
}

/** For an answer in the message box: what is chosen on the card, as text. It is never a password: Claude asks for none. */
export const useChosen = (threadId: ThreadId) => {
  const registry = useContext(RegistryContext)
  const atom = choicesAtom(threadId)
  return {
    chosenOn: (card: Card) => {
      const choices = registry.get(atom)
      const answers = card.questions.map(({ id }) => [id, answersOf(choices[`${keyOf(card)} ${id}`] ?? NOTHING)])
      return answersAsText(card.questions, Object.fromEntries(answers))
    },
    forget: (card: Card) => registry.set(atom, without(registry.get(atom), card)),
  }
}

/** What the agent wants to know before it goes on. */
export const QuestionCard = (props: {
  readonly threadId: ThreadId
  readonly approval: Card
  /** When Claude went on without an answer. */
  readonly wentOn?: number | null
  readonly onAnswer: (answer: Answer) => Promise<boolean>
}) => {
  const { approval, wentOn = null } = props
  const { by, id, clock, questions } = approval
  const stay = useStay(props.threadId, [approval])
  const [choices, setChoices] = useAtom(choicesAtom(props.threadId))
  const [secrets, setSecrets] = useAtom(secretsAtom(props.threadId))
  const card = keyOf(approval)
  const choiceOf = (question: Question) => (question.secret ? secrets : choices)[`${card} ${question.id}`] ?? NOTHING
  const choose = (question: Question, choice: Choice) =>
    (question.secret ? setSecrets : setChoices)((now) => ({ ...now, [`${card} ${question.id}`]: choice }))
  const forget = (now: Choices) => without(now, approval)
  const [busy, setBusy] = useState(false)
  const answers = questions.map((question) => [question.id, answersOf(choiceOf(question))] as const)
  const isReady = answers.every(([, given]) => given.length > 0)
  const answer = async (answer: Answer) => {
    setBusy(true)
    if (await props.onAnswer(answer)) {
      setChoices(forget)
      setSecrets(forget)
    }
    // Also then, as an answer that waits in the queue can be taken back.
    setBusy(false)
  }
  return (
    <form
      aria-label="Questions"
      data-waiting={id}
      tabIndex={-1}
      className="space-y-3 rounded-lg border border-warn p-3 wrap-anywhere"
      {...stay}
      onSubmit={(event) => {
        event.preventDefault()
        if (isReady && !busy) void answer(Object.fromEntries(answers))
      }}
    >
      {by && <p className="text-muted">{askedBy(by)}</p>}
      {questions.map((question) => (
        <QuestionField
          key={question.id}
          name={`${id}/${question.id}`}
          question={question}
          choice={choiceOf(question)}
          onChange={(choice) => choose(question, choice)}
        />
      ))}
      {wentOn !== null && <p className="text-muted">Claude went on without an answer at {momentOf(wentOn)}.</p>}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="submit"
          disabled={busy || !isReady}
          className="rounded bg-accent px-3 py-1 text-bg disabled:opacity-40"
          onClick={once()}
        >
          Answer
        </button>
        <button
          type="button"
          disabled={busy}
          title={wentOn === null ? 'The agent decides by itself' : 'Leaves it as the agent decided'}
          className="rounded border border-line px-3 py-1 hover:bg-panel disabled:opacity-50"
          onClick={once(() => answer('decline'))}
        >
          Skip
        </button>
        {clock && (
          <span className="text-xs text-muted" title="Unless you click or type here or in the message box">
            {clock.does === 'skip' ? 'Skips itself' : 'Claude goes on without you'} at {momentOf(clock.at)}
          </span>
        )}
      </div>
    </form>
  )
}
