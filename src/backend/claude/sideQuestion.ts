import { ProviderError } from '../Driver.ts'

/** What Claude answers beside its conversation. `synthetic`: it is Claude Code that says why there is no answer. */
export type SideReply = { readonly response: string; readonly synthetic: boolean } | null

/** Without this Claude may do what the turn is about instead of answering. */
export const besideTurn = (question: string) =>
  `The request above is being handled by the main agent. Do not start on it. Answer only this: ${question}`

/** The answer, or why there is none. */
export const answerIn = (reply: SideReply) => {
  if (reply === null) return new ProviderError({ message: 'Claude gave no answer.' })
  if (!reply.synthetic) return reply.response
  const why = reply.response.replace(/^\((.*)\)$/s, '$1')
  return new ProviderError({ message: /can.t run tools/.test(why) ? 'Claude needs a tool to answer that.' : why })
}
