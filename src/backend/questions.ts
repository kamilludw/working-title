import { randomUUID } from 'node:crypto'
import { type Answer, type Approval, type Item, ItemId } from '../shared/domain.ts'

type Questions = Extract<Approval, { _tag: 'Questions' }>

/** What stays in the transcript once the user has answered an agent's questions, or skipped them. */
export const answeredItem = ({ questions }: Questions, answer: Answer): Item => {
  const answers = typeof answer === 'string' ? null : answer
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
