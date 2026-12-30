import { randomUUID } from 'node:crypto'
import { type Answer, type Approval, answersIn, type Item, ItemId, isWords, type Refusal } from '../shared/domain.ts'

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

/** What stays of a request that the user declined with a reason. */
export const refusedItem = (question: string, { because }: Refusal) => saidItem(question, because)
