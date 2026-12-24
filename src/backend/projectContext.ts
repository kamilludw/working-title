import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Effect } from 'effect'
import type { ProjectContext } from '../shared/domain.ts'
import { Rejected } from '../shared/rejected.ts'
import { findClaudeSkills, findSkills, foldersUpwards } from './claude/skills.ts'
import * as SharedContext from './SharedContext.ts'

/** What the agents get in a folder, for the user to see. */
export const readProjectContext = Effect.fn('readProjectContext')(function* (cwd: string) {
  const { instructions, mcpServers } = yield* SharedContext.load(cwd).pipe(
    Effect.mapError(({ message }) => new Rejected({ message })),
  )
  const home = homedir()
  return yield* Effect.promise(async (): Promise<ProjectContext> => {
    const skills = [...(await findSkills(cwd, home)), ...(await findClaudeSkills(cwd, home, true))]
    return {
      instructions: [
        ...(instructions === '' ? [] : [join(home, '.agents/AGENTS.md')]),
        ...foldersUpwards(cwd)
          .flatMap((dir) => ['AGENTS.md', 'CLAUDE.md'].map((name) => join(dir, name)))
          .filter((path) => existsSync(path)),
      ],
      skills: [...new Set(skills.map(({ name }) => name))].sort(),
      mcpServers: Object.keys(mcpServers),
    }
  })
})
