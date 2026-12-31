import { Effect } from 'effect'
import type { ProjectId } from '../../shared/domain.ts'
import { Rejected } from '../../shared/rejected.ts'
import { Exec } from '../Exec.ts'
import { FolderEnv, LoginEnv } from '../LoginEnv.ts'
import { Store } from '../Store.ts'
import { Ports } from './Ports.ts'
import { makePackages } from './packages.ts'
import * as Repo from './repo.ts'

const SETUP_TIMEOUT = 900_000
/** Of what a failed setup command said. */
const MAX_OUTPUT = 2_000
const THEIRS = 'A fork’s branch is checked out here now, so the setup command did not run.'

/** Runs a project's setup command in a new folder. `kept`: the folder for the npm packages of each project. */
export const makeSetUp = Effect.fnUntraced(function* (kept: string) {
  const store = yield* Store
  const login = yield* LoginEnv
  const folderEnv = yield* FolderEnv
  const ports = yield* Ports
  const packages = makePackages(kept)
  return {
    packages,
    /**
     * Null when all went well, or there is no such command. `own`: the code that is known to be from the repo itself,
     * though its branch follows `refs/pull` once its own is gone.
     */
    setUp: Effect.fnUntraced(function* (projectId: ProjectId, cwd: string, own: string | undefined) {
      const command = yield* store.setup(projectId)
      if (command === null) return null
      const env = yield* login
      const { run } = yield* Exec
      // Somebody can switch there while files are copied, and while the shell starts.
      const isTheirs = Effect.gen(function* () {
        return (yield* Repo.readCodeOf(cwd)) !== own && (yield* Repo.seemsStrange(cwd))
      })
      if (yield* isTheirs) return THEIRS
      const chosen = { ...(yield* folderEnv(cwd)), ...(yield* ports.envOf(projectId, cwd)) }
      const theirs = new Rejected({ message: THEIRS })
      const shell = Effect.fnUntraced(function* (line: string) {
        if (yield* isTheirs) return yield* theirs
        // The user's own command line, so it needs their shell.
        return yield* run(env.SHELL ?? '/bin/zsh', ['-c', line], { cwd, env: chosen, timeout: SETUP_TIMEOUT })
      })
      return yield* packages.setUp(command, cwd, projectId, shell).pipe(
        Effect.map(({ code, stderr, stdout }) =>
          code === 0
            ? null
            : `The setup command failed (${code}).\n${`${stdout}\n${stderr}`.trim().slice(-MAX_OUTPUT)}`,
        ),
        Effect.catchIf(
          (error) => error === theirs,
          () => Effect.succeed(THEIRS),
        ),
      )
    }),
  }
})
export type SetUp = Effect.Success<ReturnType<typeof makeSetUp>>
