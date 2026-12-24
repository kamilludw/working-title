import { mkdir } from 'node:fs/promises'
import { Effect } from 'effect'
import { SCRATCH } from '../shared/domain.ts'
import { Rejected } from '../shared/rejected.ts'
import { ScratchRpc } from '../shared/rpc/scratch.ts'
import { Threads } from './Threads.ts'

/** Chats without a project of the user's. `folder` is the app's own; what agents write there stays. */
export const scratchHandlers = Effect.fnUntraced(function* (folder: string) {
  const threads = yield* Threads
  const makeFolder = Effect.tryPromise({
    try: () => mkdir(folder, { recursive: true, mode: 0o700 }),
    catch: () => new Rejected({ message: 'The folder for scratch chats could not be made.' }),
  })
  // Somebody may have tidied it away, and its chats need it.
  yield* Effect.ignore(makeFolder)
  return ScratchRpc.of({
    CreateScratchChat: Effect.fnUntraced(function* () {
      yield* makeFolder
      const { id } = yield* threads.addProject(folder, { id: SCRATCH, name: 'Scratch' })
      return yield* threads.createThread(id)
    }),
  })
})
