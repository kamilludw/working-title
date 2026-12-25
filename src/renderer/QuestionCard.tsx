import { useAtom } from '@effect/atom-react'
import { Atom } from 'effect/reactivity'
import { Fragment, useState } from 'react'
import { type Answer, type Approval, askedBy, type Question, type ThreadId } from '../shared/domain.ts'
import { InlineCode } from './InlineCode.tsx'
import { once } from './once.ts'

interface Choice {
  readonly labels: ReadonlyArray<string>
  /** What the user wrote, and whether that counts. */
  readonly own: string
  readonly isOwn: boolean
}
const NOTHING: Choice = { labels: [], own: '', isOwn: false }

/**
 * Kept while the user looks something up in another chat. By chat and what is asked: agents count their questions from 0,
 * and again in each session.
 */
const choicesAtom = Atom.family((_: string) => Atom.make<Readonly<Record<string, Choice>>>({}).pipe(Atom.keepAlive))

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

/** What the agent wants to know before it goes on. */
export const QuestionCard = (props: {
  readonly threadId: ThreadId
  readonly approval: Extract<Approval, { _tag: 'Questions' }>
  readonly onAnswer: (answer: Answer) => Promise<boolean>
}) => {
  const { by, id, questions } = props.approval
  // More questions can join the first one, and must not empty the card.
  const [choices, setChoices] = useAtom(choicesAtom(JSON.stringify([props.threadId, id, questions[0]])))
  const [busy, setBusy] = useState(false)
  const answers = questions.map((question) => [question.id, answersOf(choices[question.id] ?? NOTHING)] as const)
  const isReady = answers.every(([, given]) => given.length > 0)
  const answer = async (answer: Answer) => {
    setBusy(true)
    if (await props.onAnswer(answer)) setChoices({})
    // Also then, as an answer that waits in the queue can be taken back.
    setBusy(false)
  }
  return (
    <form
      aria-label="Questions"
      data-waiting={id}
      tabIndex={-1}
      className="space-y-3 rounded-lg border border-warn p-3"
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
          choice={choices[question.id] ?? NOTHING}
          onChange={(choice) => setChoices({ ...choices, [question.id]: choice })}
        />
      ))}
      <div className="flex gap-2">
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
          title="The agent decides by itself"
          className="rounded border border-line px-3 py-1 hover:bg-panel disabled:opacity-50"
          onClick={once(() => answer('decline'))}
        >
          Skip
        </button>
      </div>
    </form>
  )
}
