import type { GitHubError, PullRequestAnswer } from './pullRequest.ts'

const SECOND = 1_000
const MINUTE = 60 * SECOND

/** How long an answer is good for, in milliseconds. */
export const goodFor = (answer: PullRequestAnswer | null) => {
  if (answer?._tag !== 'Found') return 2 * MINUTE
  const { checks, mergeability, state } = answer.pullRequest
  if (state === 'merged' || state === 'closed') return 2 * MINUTE
  // GitHub works that out in a few seconds, once somebody asks.
  if (mergeability === 'checking') return 10 * SECOND
  return checks.some((check) => check.state === 'running') ? 30 * SECOND : 2 * MINUTE
}
/** How long to leave GitHub alone after it failed that many times in a row, in milliseconds. */
export const backOff = (failures: number, reason: GitHubError['reason'] | null) => {
  // Nothing reaches GitHub then, so there is nothing to spare it, and the network may be back any moment.
  if (reason === 'offline') return 2 * MINUTE
  const [first, longest] = reason === 'limited' ? [15, 60] : [2, 5]
  return Math.min(first * 2 ** (failures - 1), longest) * MINUTE
}
