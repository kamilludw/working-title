import { homedir } from 'node:os'
import { join } from 'node:path'
import { Effect } from 'effect'
import type { ProjectContext } from '../shared/domain.ts'
import { Rejected } from '../shared/rejected.ts'
import { findClaudeSkills, findSkills } from './claude/skills.ts'
import { instructionFiles } from './codex/claudeMd.ts'
import { projectServers } from './context/projectServers.ts'
import { LoginEnv } from './LoginEnv.ts'
import * as SharedContext from './SharedContext.ts'
import { whoseCode } from './worktrees/heldBack.ts'

/** What the agents get in a folder, for the user to see. */
export const readProjectContext = Effect.fn('readProjectContext')(function* (cwd: string) {
  const { instructions, mcpServers } = yield* SharedContext.load(cwd).pipe(
    Effect.mapError(({ message }) => new Rejected({ message })),
  )
  const leavesOut = (yield* whoseCode(cwd)) !== 'own'
  const { CLAUDE_CONFIG_DIR } = yield* yield* LoginEnv
  const home = homedir()
  return yield* Effect.promise(async (): Promise<ProjectContext> => {
    const from = leavesOut ? null : cwd
    const skills = [...(await findSkills(from, home)), ...(await findClaudeSkills(from, home, true))]
    const own = leavesOut ? {} : (await projectServers(cwd, CLAUDE_CONFIG_DIR)).servers
    const added = Object.keys(own).filter((name) => !Object.hasOwn(mcpServers, name))
    return {
      instructions: [
        ...(instructions === '' ? [] : [join(home, '.agents/AGENTS.md')]),
        ...(await instructionFiles(cwd)),
      ],
      skills: [...new Set(skills.map(({ name }) => name))].sort(),
      mcpServers: [...Object.keys(mcpServers), ...added.map((name) => `${name} (the project’s)`)],
    }
  })
})
