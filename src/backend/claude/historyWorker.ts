import { parentPort, workerData } from 'node:worker_threads'
import type { Question } from './askHistory.ts'
import { adopt, copyUpTo, listConversations } from './history.ts'

const answer = (question: Question) => {
  switch (question._tag) {
    case 'List':
      return listConversations()
    case 'Adopt':
      return adopt(question.id, question.places)
    case 'Copy':
      return copyUpTo(question.cut)
  }
}
parentPort?.postMessage(await answer(workerData))
