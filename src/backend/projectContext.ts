import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Effect } from 'effect'
import type { ProjectContext } from '../shared/domain.ts'
import { Rejected } from '../shared/rejected.ts'
import { findSkills, foldersUpwards } from './claude/skills.ts'
import * as SharedContext from './SharedContext.ts'

/** What the agents get in a folder, for the user to see. */
export const readProjectContext = Effect.fn('readProjectContext')(function* (cwd: string) {
  const { instructions, mcpServers, memoryDir } = yield* SharedContext.load(cwd).pipe(
    Effect.mapError(({ message }) => new Rejected({ message })),
  )
  const home = homedir()
  return yield* Effect.promise(async (): Promise<ProjectContext> => {
    const skills = await findSkills(cwd, home)
    const notes = (await readdir(memoryDir)).filter((name) => name.endsWith('.md') && name !== 'MEMORY.md')
    return {
      instructions: [
        ...(instructions === '' ? [] : [join(home, '.agents/AGENTS.md')]),
        ...foldersUpwards(cwd)
          .flatMap((dir) => ['AGENTS.md', 'CLAUDE.md'].map((name) => join(dir, name)))
          .filter((path) => existsSync(path)),
      ],
      skills: [...new Set(skills.map(({ name }) => name))].sort(),
      mcpServers: Object.keys(mcpServers),
      memories: notes.length,
    }
  })
})
