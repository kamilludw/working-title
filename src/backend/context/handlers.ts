import { Effect } from 'effect'
import type { ProjectId } from '../../shared/domain.ts'
import { Rejected } from '../../shared/rejected.ts'
import { ContextRpc } from '../../shared/rpc/context.ts'
import { Desktop } from '../Desktop.ts'
import { LoginEnv } from '../LoginEnv.ts'
import { findMemory, memoryDirOf, repoRoot } from '../SharedContext.ts'
import { Store } from '../Store.ts'
import { Threads } from '../Threads.ts'
import { findClaudes } from './claudeMemory.ts'
import { addMcpServer, listMcpServers, removeMcpServer } from './mcpServers.ts'
import { deleteNote, listMemory, listSharedSkills, readDoc, saveDoc } from './sharedDocs.ts'
import { listUnopened } from './unopened.ts'

export const contextHandlers = Effect.gen(function* () {
  const threads = yield* Threads
  const login = yield* LoginEnv
  const { trash } = yield* Desktop
  const store = yield* Store
  const rejected = ({ message }: { readonly message: string }) => new Rejected({ message })
  const memoryOf = (projectId: ProjectId) =>
    threads.folderOf({ projectId, threadId: null }).pipe(Effect.flatMap(findMemory), Effect.mapError(rejected))
  const none = new Rejected({ message: 'This is not in a project.' })
  return ContextRpc.of({
    ReadDoc: ({ doc }) => readDoc(doc, doc._tag === 'Memory' ? memoryOf(doc.projectId) : none),
    SaveDoc: ({ doc, ...text }) => saveDoc(doc, text, doc._tag === 'Memory' ? memoryOf(doc.projectId) : none),
    ListMemory: ({ projectId }) => Effect.flatMap(memoryOf(projectId), listMemory),
    ListUnopened: Effect.fnUntraced(function* ({ projectId }) {
      const dir = yield* memoryOf(projectId)
      const root = yield* Effect.mapError(repoRoot(yield* threads.folderOf({ projectId, threadId: null })), rejected)
      // Until it became Claude's, chats knew it by the app's own name.
      return yield* listUnopened(projectId, [dir, memoryDirOf(root)], Date.now()).pipe(
        Effect.provideService(Store, store),
      )
    }),
    DeleteMemory: ({ changedAt, file, projectId }) => deleteNote(file, changedAt, memoryOf(projectId), trash),
    FindClaudesMemory: Effect.fnUntraced(function* ({ projectId }) {
      const cwd = yield* threads.folderOf({ projectId, threadId: null })
      return yield* findClaudes(cwd, (yield* login).CLAUDE_CONFIG_DIR)
    }),
    UseClaudesMemory: Effect.fnUntraced(function* ({ projectId }) {
      yield* threads.useClaudesMemory(projectId, (yield* login).CLAUDE_CONFIG_DIR)
    }),
    ListSharedSkills: () => listSharedSkills,
    ListMcpServers: () => Effect.flatMap(login, listMcpServers),
    AddMcpServer: (server) => addMcpServer(server),
    RemoveMcpServer: ({ name }) => removeMcpServer(name),
  })
})
