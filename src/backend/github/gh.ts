import { Effect, Schema } from 'effect'
import { GitHubError } from '../../shared/pullRequest.ts'
import { Exec, type ExecOptions, type Output } from '../Exec.ts'

export interface Repo {
  readonly host: string
  readonly owner: string
  readonly name: string
}

const ENV = {
  // It must never ask, or change what it prints for a terminal.
  GH_PROMPT_DISABLED: '1',
  GH_NO_UPDATE_NOTIFIER: '1',
  GH_SPINNER_DISABLED: '1',
  GH_PAGER: 'cat',
  CLICOLOR_FORCE: '0',
  NO_COLOR: '1',
}

const REASONS: ReadonlyArray<readonly [GitHubError['reason'], RegExp, string]> = [
  [
    'noRepo',
    /none of the git remotes|no git remotes/i,
    'No remote of this folder is on a GitHub you are signed in to.',
  ],
  ['noRepo', /Could not resolve to a Repository/i, 'Your account can’t see this repository on GitHub.'],
  ['sso', /SAML enforcement/i, 'The organisation wants you to authorise gh for single sign-on.'],
  ['limited', /rate limit|abuse detection/i, 'GitHub got too many requests. It will be asked again later.'],
  [
    'signedOut',
    /gh auth login|HTTP 401|Bad credentials/i,
    'Not signed in to GitHub. Run gh auth login in the terminal.',
  ],
  [
    'offline',
    /error connecting to|dial tcp|no such host|connection (refused|reset)|network is unreachable|TLS handshake|i\/o timeout/i,
    'GitHub can’t be reached.',
  ],
]

const TOO_LONG = 'GitHub took too long to answer.'

/** What to tell the user about a `gh` that failed. */
export const problemOf = ({ code, stderr }: Pick<Output, 'code' | 'stderr'>) => {
  const [reason, , message] = REASONS.find(([, pattern]) => pattern.test(stderr)) ??
    // What `gh` uses for "not signed in", in whatever words.
    (code === 4 ? REASONS[4] : undefined) ?? ['other' as const, null, null]
  const own = stderr
    .trim()
    .replace(/^gh: |^GraphQL: |(?<=: )GraphQL: | \(\w+\)$/gm, '')
    .slice(0, 600)
  const link = reason === 'sso' ? (/https:\/\/\S+\/sso\?\S+/.exec(stderr)?.[0] ?? null) : null
  return new GitHubError({ reason, message: message ?? (own || 'gh failed without saying why.'), link })
}

/** Runs gh and returns whatever it says and how it ended. */
export const tryGh = Effect.fnUntraced(function* (args: ReadonlyArray<string>, options: ExecOptions) {
  const exec = yield* Exec
  return yield* exec.run('gh', args, { ...options, env: ENV }).pipe(
    Effect.mapError(({ message }) =>
      // The folder exists: git ran in it just before.
      message.includes('could not be started')
        ? new GitHubError({ reason: 'noGh', message: 'Install gh, GitHub’s command line tool, first.', link: null })
        : message.includes('took too long')
          ? // What a network that swallows everything looks like.
            new GitHubError({ reason: 'offline', message: TOO_LONG, link: null })
          : new GitHubError({ reason: 'other', message, link: null }),
    ),
  )
})

/** Runs gh and returns its output. */
export const gh = Effect.fnUntraced(function* (args: ReadonlyArray<string>, options: ExecOptions) {
  const output = yield* tryGh(args, options)
  return output.code === 0 ? output.stdout : yield* problemOf(output)
})

export const repoArg = ({ host, name, owner }: Repo) => `--repo=${host}/${owner}/${name}`

/** Sends something that must not be there twice. gh can fail after GitHub took it, so then `arrived` asks for it. */
export const sendOnce = <A, R, R2>(
  send: Effect.Effect<A, GitHubError, R>,
  arrived: Effect.Effect<boolean, GitHubError, R2>,
) =>
  Effect.catch(send, (error) =>
    arrived.pipe(
      Effect.mapError(() =>
        error.message === TOO_LONG
          ? new GitHubError({ reason: error.reason, message: `${TOO_LONG} It may have been sent.`, link: null })
          : error,
      ),
      Effect.flatMap((isThere) => (isThere ? Effect.void : Effect.fail(error))),
    ),
  )

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** Asks GitHub's GraphQL API. */
export const graphql = <A>(schema: Schema.Decoder<A>) =>
  Effect.fnUntraced(function* (
    { host }: Pick<Repo, 'host'>,
    query: string,
    variables: Readonly<Record<string, unknown>>,
    options: ExecOptions,
  ) {
    const output = yield* tryGh(['api', 'graphql', `--hostname=${host}`, '--input', '-'], {
      ...options,
      // Not as arguments, which every process on the machine can read.
      input: JSON.stringify({ query, variables }),
    })
    // It also fails when a part is off limits, say the name of a team. The rest is still good.
    const answer = Schema.decodeUnknownOption(Schema.Struct({ data: schema }))(parseJson(output.stdout))
    if (answer._tag === 'Some') return answer.value.data
    if (output.code !== 0) return yield* problemOf(output)
    return yield* new GitHubError({
      reason: 'other',
      message: 'GitHub’s answer could not be read. Is gh up to date?',
      link: null,
    })
  })
