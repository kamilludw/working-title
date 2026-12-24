import { homedir } from 'node:os'
import { Cause, Logger } from 'effect'

/** Their messages can hold what an agent or a tool printed, or the very data that didn't fit. */
const PRIVATE = new Set(['ProviderError', 'Rejected', 'GitHubError', 'SchemaError', 'SyntaxError'])
const FRAMES = 8
const LONGEST = 300

const withoutHome = (text: string) => text.replaceAll(homedir(), '~')
/** Errors put names and values between quotes. To the end, as a name can have a quote in it. An apostrophe is none. */
const withoutQuotes = (text: string) => text.replace(/(?<!\w)["'`“].*/, '…')
/** Tokens by how they begin, what follows a `Bearer`, and addresses of people. */
const SECRETS = /\b(sk-|gh[a-z]_|github_pat_|xox[a-z]-|eyJ)\S+|\bBearer\s+\S+|\S+@\S+/gi
const scrub = (text: string) =>
  withoutHome(withoutQuotes(text.split('\n', 1)[0] ?? ''))
    .replace(SECRETS, '…')
    .slice(0, LONGEST)

/** An error for the log: what kind and where, and of its message only what can't be private. */
export const describeError = (error: unknown): string => {
  if (!(error instanceof Error)) return `a ${typeof error} was thrown`
  const { _tag } = error as { readonly _tag?: unknown }
  const name = typeof _tag === 'string' ? _tag : error.name
  const message = PRIVATE.has(name) || PRIVATE.has(error.name) ? '' : scrub(error.message)
  // The stack starts with the message, which can have lines that look like places too.
  const stack = error.stack ?? ''
  const start = stack.indexOf(error.message)
  const frames = (start < 0 ? '' : stack.slice(start + error.message.length))
    .split('\n')
    .filter((line) => /^\s+at /.test(line))
    .slice(0, FRAMES)
    .map(withoutHome)
  const why = error.cause === undefined ? [] : [`  because of ${describeError(error.cause)}`]
  return [message === '' ? name : `${name}: ${message}`, ...frames, ...why].join('\n')
}

const describeReason = (reason: Cause.Reason<unknown>) => {
  if (Cause.isFailReason(reason)) return describeError(reason.error)
  return Cause.isDieReason(reason) ? describeError(reason.defect) : 'interrupted'
}

/** Writes what the backend logs with `write`, without anything private. */
export const makeLogger = (write: (text: string) => void) =>
  Logger.make(({ cause, logLevel, message }) => {
    const parts = (Array.isArray(message) ? message : [message]).map((part) =>
      typeof part === 'string' ? scrub(part) : describeError(part),
    )
    write([`${logLevel} ${parts.join(' ')}`, ...cause.reasons.map(describeReason)].join('\n'))
  })
