import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Effect } from 'effect'
import { PKILL } from './pkill.ts'

/**
 * Claude writes commands for bash, where a pattern that fits no file stays as it is.
 *
 * What a command starts keeps a mark of its chat. MCP servers have the chat too, hence another name. Claude has a `pkill`
 * of its own, as a function, which would come first.
 */
const before = (folder: string) => `if [ -n "\${ZSH_VERSION:-}" ]; then setopt no_nomatch no_bad_pattern; fi
export HEARTHSIDE_STARTED_BY="$HEARTHSIDE_CHAT"
export PATH='${folder.replaceAll("'", `'\\''`)}':"$PATH"
unset -f pkill killall 2>/dev/null || true
`

/** Writes what the shell of Claude runs before every command, for `CLAUDE_ENV_FILE`. Null if it can't: Claude does without. */
export const writeShell = (folder: string) =>
  Effect.tryPromise(async () => {
    const bin = join(folder, 'bin')
    await mkdir(bin, { recursive: true, mode: 0o700 })
    for (const name of ['pkill', 'killall']) {
      await writeFile(join(bin, name), PKILL)
      await chmod(join(bin, name), 0o700)
    }
    const file = join(folder, 'before.sh')
    await writeFile(file, before(bin))
    return file
  }).pipe(
    Effect.catch((error) => Effect.as(Effect.logWarning('could not write the file for Claude’s shell', error), null)),
  )
