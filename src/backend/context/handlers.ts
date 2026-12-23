import { Effect } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import type { ProjectId } from '../../shared/domain.ts'
import { Rejected } from '../../shared/rejected.ts'
import { ContextRpc } from '../../shared/rpc/context.ts'
import { LoginEnv } from '../LoginEnv.ts'
import { findMemory } from '../SharedContext.ts'
import { Threads } from '../Threads.ts'
import { addMcpServer, listMcpServers, removeMcpServer } from './mcpServers.ts'
import { listMemory, listSharedSkills, readDoc, saveDoc } from './sharedDocs.ts'

export const contextHandlers = Effect.gen(function* () {
  const threads = yield* Threads
  const env = yield* LoginEnv
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const memoryOf = (projectId: ProjectId) =>
    threads.folderOf({ projectId, threadId: null }).pipe(
      Effect.flatMap(findMemory),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.mapError(({ message }) => new Rejected({ message })),
    )
  const none = new Rejected({ message: 'This is not in a project.' })
  return ContextRpc.of({
    ReadDoc: ({ doc }) => readDoc(doc, doc._tag === 'Memory' ? memoryOf(doc.projectId) : none),
    SaveDoc: ({ doc, ...text }) => saveDoc(doc, text, doc._tag === 'Memory' ? memoryOf(doc.projectId) : none),
    ListMemory: ({ projectId }) => Effect.flatMap(memoryOf(projectId), listMemory),
    ListSharedSkills: () => listSharedSkills,
    ListMcpServers: () => listMcpServers(env),
    AddMcpServer: (server) => addMcpServer(server),
    RemoveMcpServer: ({ name }) => removeMcpServer(name),
  })
})
