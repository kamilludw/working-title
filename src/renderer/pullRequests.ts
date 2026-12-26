import { branchThen, type PullRequestAnswer } from '../shared/pullRequest.ts'
import type { BranchPullRequests } from '../shared/rpc/overview.ts'
import { branchIn, type Head } from '../shared/rpc/worktrees.ts'

const SECOND = 1_000
const MINUTE = 60 * SECOND

/** How long an answer about many branches is good for, in milliseconds. */
export const allGoodFor = (answer: BranchPullRequests | null) =>
  answer?.found.some(({ checks, conflicts }) => checks === 'running' || conflicts === 'checking')
    ? 30 * SECOND
    : 2 * MINUTE

/**
 * Whether an answer is about another branch than the folder is on. `listed`: the one in the list of changes, null
 * without one, which doesn't tell whether one is rebased. Either can be the last to know of a switch, so both count.
 */
export const isOfOther = (answer: PullRequestAnswer, head: Head | null, listed: string | null) => {
  const then = branchThen(answer)
  // What git puts in the file when it keeps its branches as a reftable: no branch can be called that.
  const isTold = head?._tag === 'Detached' || (head?._tag === 'Branch' && head.name !== '.invalid')
  return (isTold && branchIn(head) !== then) || (listed !== null && listed !== then)
}

/** `72000` is `1m 12s`. */
export const duration = (milliseconds: number) => {
  const seconds = Math.max(0, Math.round(milliseconds / SECOND))
  const [hours, minutes] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60]
  if (hours > 0) return `${hours}h ${minutes}m`
  return minutes > 0 ? `${minutes}m ${seconds % 60}s` : `${seconds}s`
}

const relative = new Intl.RelativeTimeFormat('en-GB', { style: 'short' })
/** `5 min ago`. */
export const ago = (at: number, now = Date.now()) => {
  const minutes = Math.round((now - at) / MINUTE)
  if (minutes < 1) return 'now'
  if (minutes < 60) return relative.format(-minutes, 'minute')
  if (minutes < 24 * 60) return relative.format(-Math.round(minutes / 60), 'hour')
  return relative.format(-Math.round(minutes / 60 / 24), 'day')
}

interface MarkdownNode {
  type: string
  value?: string
  children?: Array<MarkdownNode>
}
/** For Markdown from GitHub, where bots use a lot of HTML: leaves only its text. */
export const textOfHtml = () => (tree: MarkdownNode) => {
  const visit = (node: MarkdownNode) => {
    if (!node.children) return
    for (const child of node.children) visit(child)
    node.children = node.children.flatMap((child): ReadonlyArray<MarkdownNode> => {
      if (child.type !== 'html') return [child]
      const value = (child.value ?? '')
        // Neither may start over at every `<`: one that never ends would take seconds.
        .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
        .replace(/<\/?[a-z][^<>]*>?/gi, ' ')
        .replace(/&nbsp;/g, ' ')
        .trim()
      if (value === '') return []
      const text = { type: 'text', value }
      return [node.type === 'paragraph' ? text : { type: 'paragraph', children: [text] }]
    })
  }
  visit(tree)
}
