import { Effect } from 'effect'
import type { ProjectId } from '../../shared/domain.ts'
import { Rejected } from '../../shared/rejected.ts'
import { ContextRpc } from '../../shared/rpc/context.ts'
import { Desktop } from '../Desktop.ts'
import { LoginEnv } from '../LoginEnv.ts'
import { findMemory, repoRoot } from '../SharedContext.ts'
import { Threads } from '../Threads.ts'
import { bringNotes, claudeMemoryDir, missingClaudeNotes } from './claudeMemory.ts'
import { addMcpServer, listMcpServers, removeMcpServer } from './mcpServers.ts'
import { deleteNote, listMemory, listSharedSkills, readDoc, saveDoc } from './sharedDocs.ts'

export const contextHandlers = Effect.gen(function* () {
  const threads = yield* Threads
  const login = yield* LoginEnv
  const { trash } = yield* Desktop
  const memoryOf = (projectId: ProjectId) =>
    threads.folderOf({ projectId, threadId: null }).pipe(
      Effect.flatMap(findMemory),
      Effect.mapError(({ message }) => new Rejected({ message })),
    )
  /** Claude's own folder and ours. */
  const memories = (projectId: ProjectId) =>
    Effect.all([
      threads.folderOf({ projectId, threadId: null }).pipe(
        Effect.flatMap(repoRoot),
        Effect.map(claudeMemoryDir),
        Effect.mapError(({ message }) => new Rejected({ message })),
      ),
      memoryOf(projectId),
    ])
  const none = new Rejected({ message: 'This is not in a project.' })
  return ContextRpc.of({
    ReadDoc: ({ doc }) => readDoc(doc, doc._tag === 'Memory' ? memoryOf(doc.projectId) : none),
    SaveDoc: ({ doc, ...text }) => saveDoc(doc, text, doc._tag === 'Memory' ? memoryOf(doc.projectId) : none),
    ListMemory: ({ projectId }) => Effect.flatMap(memoryOf(projectId), listMemory),
    DeleteMemory: ({ changedAt, file, projectId }) => deleteNote(file, changedAt, memoryOf(projectId), trash),
    CountClaudeNotes: ({ projectId }) =>
      memories(projectId).pipe(
        Effect.flatMap(([from, to]) => missingClaudeNotes(from, to)),
        Effect.map((names) => names.length),
      ),
    BringClaudeNotes: ({ projectId }) => Effect.flatMap(memories(projectId), ([from, to]) => bringNotes(from, to)),
    ListSharedSkills: () => listSharedSkills,
    ListMcpServers: () => Effect.flatMap(login, listMcpServers),
    AddMcpServer: (server) => addMcpServer(server),
    RemoveMcpServer: ({ name }) => removeMcpServer(name),
  })
})
