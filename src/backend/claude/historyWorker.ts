import { parentPort, workerData } from 'node:worker_threads'
import type { Question } from './askHistory.ts'
import { adopt, listConversations } from './history.ts'

const { folders, id } = workerData as Question
parentPort?.postMessage(await (id === null ? listConversations(folders) : adopt(id, folders)))
