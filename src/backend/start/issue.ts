import { Effect, Schema } from 'effect'
import { Rejected } from '../../shared/rejected.ts'
import { Issue } from '../../shared/rpc/start.ts'
import { ticketFrom } from '../../shared/ticket.ts'
import { gh } from '../github/gh.ts'

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Issue))
/** Whoever needs more of it can ask GitHub. */
const MAX_BODY = 20_000

/**
 * What `gh` says about an issue. Null when it can't: not installed, not signed in, or another site. Fails when asking
 * again can help, as the chat, its branch and folder keep the name that they get without it.
 */
export const readIssue = Effect.fnUntraced(
  function* (cwd: string, url: string) {
    const { issue } = ticketFrom(url)
    if (issue === null) return null
    const { body, title } = yield* gh(['issue', 'view', '--json=title,body', '--', issue], {
      cwd,
      timeout: 30_000,
    }).pipe(Effect.flatMap(decode))
    return { title, body: body.length > MAX_BODY ? `${body.slice(0, MAX_BODY)}\n…` : body }
  },
  Effect.catch((error) =>
    error._tag === 'GitHubError' && error.reason === 'offline'
      ? new Rejected({ message: `Couldn’t read the issue: ${error.message}` })
      : Effect.succeed(null),
  ),
)
