import { randomUUID } from 'node:crypto'
import {
  type Answer,
  type Approval,
  answersIn,
  askedBy,
  type Item,
  ItemId,
  isWords,
  type Refusal,
} from '../shared/domain.ts'

type Questions = Extract<Approval, { _tag: 'Questions' }>

type Action = Extract<Approval, { _tag: 'Action' }>

/** All that an action is about, as text. What changes comes before how, as a long change leaves the rest out of sight. */
export const askedIn = ({ changes = [], detail }: Pick<Action, 'changes' | 'detail'>) => {
  const names = changes.map(({ kind, path }) => `${kind} ${path}`)
  const diffs = changes.map(({ diff }, at) => {
    const text = diff.replace(/\n$/, '') || '(empty)'
    return changes.length > 1 ? `${names[at]}\n${text}` : text
  })
  return [names.join('\n'), detail, ...diffs].filter(Boolean).join('\n\n')
}

const short = (text: string) => (text.length > 200 ? `${text.slice(0, 200).toWellFormed()}…` : text)
/** Which one it is, in a line: a whole diff would say no more there. The input of a tool starts with a lone brace. */
export const lineFor = (action: Pick<Action, 'changes' | 'detail' | 'message' | 'title'>) => {
  const all = action.message?.text.trim() ?? askedIn(action)
  const what = all.startsWith('{\n') ? all.split('\n\n', 1)[0]?.replace(/\n\s*/g, ' ') : all.split('\n', 1)[0]
  return `${action.title} ${short(what ?? '')}`.trim()
}

const saidItem = (question: string, answer: string, typed?: true): Item => ({
  id: ItemId.make(randomUUID()),
  status: 'completed',
  content: { _tag: 'Answers', answers: [{ question, answer }], ...(typed && { typed }) },
})

/** What stays in the transcript once the user has answered an agent's questions, or skipped them. */
export const answeredItem = ({ questions }: Questions, answer: Answer): Item => {
  if (isWords(answer)) return saidItem(questions.map(({ text }) => text).join(' '), answer.text, true)
  const answers = answersIn(answer)
  return {
    id: ItemId.make(randomUUID()),
    status: answers ? 'completed' : 'declined',
    content: {
      _tag: 'Answers',
      answers: questions.map(({ id, secret, text }) => {
        const given = answers?.[id]?.join(', ')
        return { question: text, answer: given && secret ? '••••' : given || null }
      }),
    },
  }
}

const WENT_ON = 'Claude went on without an answer.'
/** The questions, once Claude goes on without an answer. They have been open `since` they were asked. */
export const openItem = ({ by, questions }: Questions, since: number, now: number): Item => ({
  id: ItemId.make(randomUUID()),
  status: 'completed',
  at: since,
  content: {
    _tag: 'AgentMessage',
    text: [...(by ? [askedBy(by)] : []), ...questions.map(({ text }) => text), WENT_ON].join('\n\n'),
    asks: questions,
    wentOn: now,
  },
})

/** What stays of a request that the user declined with a reason. */
export const refusedItem = (action: Action, { because }: Refusal) => saidItem(lineFor(action), because)
