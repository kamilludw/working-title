import { Effect } from 'effect'
import type { AccountStatus } from '../shared/domain.ts'
import { type Home, ProviderError } from './Driver.ts'
import type { LoginEnv } from './LoginEnv.ts'
import { type AgentCli, firstOnPath, locate } from './locate.ts'

const quoted = (text: string) => (/[^\w@%+=:,./-]/.test(text) ? `'${text.replaceAll("'", `'\\''`)}'` : text)

/**
 * What to type to sign the user's own login in, which the app never does. Asked anew each time: a path inside a desktop
 * app changes with its updates.
 */
const commandFor = Effect.fnUntraced(function* (cli: AgentCli, login: LoginEnv['Service']) {
  const env = yield* login
  const path = yield* locate(cli, env)
  const typed = yield* firstOnPath(cli, env)
  return `${path === typed ? cli.command : quoted(path)} ${cli.signIn}`
})

/** Completes an error about a missing sign-in. */
export const tellSignIn =
  (cli: AgentCli, login: LoginEnv['Service'], home: Home) =>
  <A, R>(effect: Effect.Effect<A, ProviderError, R>) =>
    Effect.catch(effect, (error) =>
      error.isSignedOut && home === null
        ? Effect.flatMap(
            commandFor(cli, login),
            (command) =>
              new ProviderError({ message: `${cli.name} is not signed in. Run \`${command}\` in a terminal.` }),
          )
        : Effect.fail(error),
    )

export const withSignIn = Effect.fnUntraced(function* (
  cli: AgentCli,
  login: LoginEnv['Service'],
  home: Home,
  status: AccountStatus,
) {
  if (status._tag === 'SignedIn' || home !== null) return status
  return { ...status, command: yield* commandFor(cli, login) }
})
