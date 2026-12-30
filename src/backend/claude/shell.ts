import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Effect } from 'effect'

/** Claude writes commands for bash, where a pattern that fits no file stays as it is. */
const BEFORE = `if [ -n "\${ZSH_VERSION:-}" ]; then setopt no_nomatch no_bad_pattern; fi
`

/** Writes what the shell of Claude runs before every command, for `CLAUDE_ENV_FILE`. Null if it can't: Claude does without. */
export const writeShell = (folder: string) =>
  Effect.tryPromise(async () => {
    await mkdir(folder, { recursive: true, mode: 0o700 })
    const file = join(folder, 'before.sh')
    await writeFile(file, BEFORE)
    return file
  }).pipe(
    Effect.catch((error) => Effect.as(Effect.logWarning('could not write the file for Claude’s shell', error), null)),
  )
