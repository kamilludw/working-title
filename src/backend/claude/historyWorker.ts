import { parentPort, workerData } from 'node:worker_threads'
import { deleteSession } from '@anthropic-ai/claude-agent-sdk'
import type { Question } from './askHistory.ts'
import { adopt, copyUpTo, hear, keep, listConversations } from './history.ts'

const tell = (answer: unknown) => parentPort?.postMessage(answer)
const answer = async (question: Question) => {
  switch (question._tag) {
    case 'List':
      return tell(await listConversations())
    case 'Adopt':
      return tell(await adopt(question.id, question.places))
    case 'Copy':
      return tell(await copyUpTo(question.cut))
    case 'Forget':
      return tell(await deleteSession(question.id))
    case 'Keep':
      return tell(await keep(question.ids, question.quietSince))
    case 'Hear':
      for (const id of question.ids) tell(await hear(id))
  }
}
await answer(workerData)
