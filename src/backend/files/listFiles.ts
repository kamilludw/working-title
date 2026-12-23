import { Effect } from 'effect'
import { git } from '../git/git.ts'

/** Every file in a folder that git doesn't ignore, also new ones. */
export const listFiles = Effect.fn('listFiles')(function* (cwd: string) {
  const args = ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--deduplicate']
  return (yield* git(args, { cwd })).split('\0').filter(Boolean)
})
