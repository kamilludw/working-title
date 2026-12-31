import { homedir, hostname, userInfo } from 'node:os'
import { Effect } from 'effect'
import { setting } from '../git/git.ts'
import { isBasic, LoginEnv } from '../LoginEnv.ts'

/** Where every Mac and Linux has folders of one user. */
const OF_A_USER = /\/(users|home|var\/folders)\/[^/\s]/i
/** How known keys begin, and any other long run of letters and digits. */
const KEY =
  /\b(sk-|gh[a-z]_|github_pat_|glpat-|xox[a-z]-|AKIA|ASIA|AIza|GOCSPX-|eyJ)[\w-]{8,}|-----BEGIN |(?=[a-z+_=]*\d)(?=\d*[a-z+_=])[\w+=]{32,}/i
/** A key in base64: small and capital letters with digits, which a path or a name of that length seldom has. */
const BASE64 = /(?<![\w+/=-])(?=[\w+/=-]*[a-z])(?=[\w+/=-]*[A-Z])(?=[\w+/=-]*\d)[\w+/=-]{32,}/
const PASSWORD_IN_URL = /:\/\/[^/\s:@]*:[^/\s@]+@/
/** Shorter ones are words of many texts. */
const LEAST = { name: 3, value: 8 }

/**
 * Tells whether a text has something of this computer that must not go public: a path of a user, who that is, a key, or
 * the value of a variable that agents don't get. It would rather say so once too often: an example is easily replaced.
 */
export const makeIsPrivate = Effect.fnUntraced(function* (root: string) {
  const env = yield* yield* LoginEnv
  const [name, email] = yield* Effect.all([setting(root, 'user.name'), setting(root, 'user.email')])
  const names = [userInfo().username, hostname().split('.')[0] ?? '', name, email]
    .filter(({ length }) => length >= LEAST.name)
    .map((it) => new RegExp(`(?<![\\p{L}\\p{N}])${RegExp.escape(it)}(?![\\p{L}\\p{N}])`, 'iu'))
  const values = [
    ...[homedir(), env.HOME ?? ''].filter(({ length }) => length > 1),
    ...Object.entries(env).flatMap(([name, value = '']) =>
      isBasic(name) || value.length < LEAST.value ? [] : [value],
    ),
  ].map((it) => it.toLowerCase())
  return (text: string) =>
    OF_A_USER.test(text) ||
    KEY.test(text) ||
    BASE64.test(text) ||
    PASSWORD_IN_URL.test(text) ||
    names.some((it) => it.test(text)) ||
    values.some((it) => text.toLowerCase().includes(it))
})
