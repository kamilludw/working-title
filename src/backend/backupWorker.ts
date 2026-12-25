import { DatabaseSync } from 'node:sqlite'
import { workerData } from 'node:worker_threads'
import type { Copying } from './backup.ts'

const { from, to } = workerData as Copying
// Others write to it meanwhile: the copy is of the moment it began.
new DatabaseSync(from, { readOnly: true, timeout: 10_000 }).prepare('VACUUM INTO ?').run(to)
