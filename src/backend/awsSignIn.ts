import { tmpdir } from 'node:os'
import { Effect } from 'effect'
import type { Item } from '../shared/domain.ts'
import { Exec } from './Exec.ts'

/** What the `aws` program says when only a new sign-in helps. */
const EXPIRED =
  /Token has expired and refresh failed|Error loading SSO Token|The SSO session associated with this profile has expired/
/** A name as it stands there. What a shell would still fill in is none. */
const PROFILE = /(?:(?<!\S)--profile(?:\s+|=)|(?<![\w$])AWS_PROFILE=)(["']?)(\w[\w.@+-]*)\1(?=["'\s;|&)]|$)/g

/** The profiles of the commands that failed for want of a sign-in. */
export const profilesIn = (items: ReadonlyArray<Item>): ReadonlyArray<string> => {
  const named = items.flatMap(({ content }) =>
    content._tag === 'Command' && EXPIRED.test(content.output)
      ? [...content.command.matchAll(PROFILE)].flatMap(([, , name]) => name ?? [])
      : [],
  )
  return [...new Set(named)]
}

/** Never signs in by itself. `unknown` when `aws` can't tell, say without a network. */
export const askSignIn = Effect.fnUntraced(
  function* (profile: string) {
    const exec = yield* Exec
    const { code, stderr, stdout } = yield* exec.run('aws', ['sts', 'get-caller-identity', '--profile', profile], {
      cwd: tmpdir(),
    })
    if (code === 0) return 'works'
    return EXPIRED.test(stdout + stderr) ? 'expired' : 'unknown'
  },
  Effect.orElseSucceed(() => 'unknown' as const),
)
