import { assert, it } from '@effect/vitest'
import { Effect } from 'effect'
import { Exec, type Output } from '../src/backend/Exec.ts'
import { makeGitHub } from '../src/backend/github/handlers.ts'
import type { PullRequest, PullRequestAction } from '../src/shared/pullRequest.ts'
import { pageOf, rawPullRequest, reviewThread } from './fakeGh.ts'

const BY = {
  me: { author: { login: 'me', __typename: 'User' }, viewerDidAuthor: true },
  ben: { author: { login: 'ben', __typename: 'User' }, viewerDidAuthor: false },
}
const TIME = '2026-12-23T14:00:00Z'
/** The rest of a comment, and of a review. */
const REST = { authorAssociation: 'MEMBER', createdAt: TIME, diffHunk: '', state: 'COMMENTED', submittedAt: TIME }
const REPO = {
  ...{ defaultBranchRef: { name: 'main' }, pullRequestTemplates: [], viewerPermission: 'WRITE' },
  ...{ mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: false },
  viewerDefaultMergeMethod: 'SQUASH',
}
const GIT = [
  ['config', 'remote.origin.url\nhttps://github.com/acme/shop.git\0'],
  ['symbolic-ref', 'refs/heads/basket\n'],
] as const

/** The same numbers for the same seed. */
const dice = (seed: number) => {
  let a = seed
  return (below: number) => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) % below
  }
}

/** One pull request, a user with the panel open, and others who change it meanwhile. Now and then gh fails. */
const play = Effect.fnUntraced(function* (seed: number) {
  const roll = dice(seed)
  let count = 0
  const said = (by: keyof typeof BY, body: string) => ({ ...REST, ...BY[by], id: `C${++count}`, body })
  const threadOf = (isResolved: boolean) => ({
    ...reviewThread(),
    ...{ id: `T${++count}`, isResolved, comments: { nodes: [said('ben', 'Why?')] } },
  })
  const threads = [threadOf(false)]
  const reviews: Array<unknown> = []
  /** GitHub makes a review of a reply too. */
  const replyTo = (nodes: Array<unknown>, body: string) => {
    nodes.push(said('me', body))
    reviews.push({ ...said('me', ''), comments: { nodes: [{ replyTo: { id: 'C1' } }] } })
  }
  /** The runs of workflows, and whether each is over. */
  const runs = new Map([1, 2, 3].map((run) => [run, true]))
  let [base, sha] = ['main', '0'.repeat(40)]
  /** What was done on GitHub. */
  const done: Array<string> = []
  /** When gh fails at the next change: after GitHub made it, or before. */
  let trouble: 'after' | 'before' | null = null

  const answer = (query: string, asked: Readonly<Record<string, string>>) => {
    const thread = threads.find(({ id }) => id === asked.thread)
    const nodes = thread?.comments.nodes ?? []
    if (query.includes('ThreadReply(')) {
      replyTo(nodes, asked.body ?? '')
      done.push('reply')
      return { addPullRequestReviewThreadReply: {} }
    }
    if (query.includes('resolveReviewThread')) {
      if (thread) thread.isResolved = true
      done.push(`resolve ${thread?.id} after ${nodes.findLast(({ viewerDidAuthor }) => !viewerDidAuthor)?.id}`)
      return { resolveReviewThread: {} }
    }
    if (query.includes('addPullRequestReview(')) {
      reviews.push({ ...said('me', asked.body ?? ''), state: asked.event === 'APPROVE' ? 'APPROVED' : 'COMMENTED' })
      done.push('review')
      return { addPullRequestReview: {} }
    }
    if (query.includes('on PullRequestReviewThread')) return { node: { comments: { nodes: nodes.slice(-30) } } }
    const now = { baseRefName: base, headRefOid: sha, reviewThreads: { nodes: threads }, reviews: { nodes: reviews } }
    const page = pageOf(rawPullRequest(now), asked.before)
    if (asked.before !== undefined) return { node: page }
    return { repository: { ...REPO, pullRequest: page } }
  }
  const says = (stdout: string): Output => ({ code: 0, stdout, stderr: '' })
  const fails = (stderr: string): Output => ({ code: 1, stdout: '', stderr })
  const gh = (args: ReadonlyArray<string>, input: string): Output => {
    if (args[0] === 'repo') return says('{"url":"https://github.com/acme/shop"}')
    if (args[0] === 'run') {
      if (!runs.get(Number(args[2]))) return fails('This workflow is already running')
      done.push(`run ${args[2]}`)
      return says('')
    }
    if (args[0] === 'pr') {
      if (!args.includes(`--match-head-commit=${sha}`)) return fails('Head branch was modified.')
      done.push(`merge ${sha} into ${base}`)
      return says('')
    }
    const { query, variables } = JSON.parse(input)
    const how = query.includes('mutation') ? trouble : null
    if (how) trouble = null
    const data = how === 'before' ? null : answer(query, variables)
    // The user's agent, before the app can look.
    if (how && query.includes('addPullRequestReview(') && roll(2) === 0)
      replyTo(threads[0]?.comments.nodes ?? [], 'Ok.')
    if (how === 'before') return fails('gh: HTTP 502')
    return how === 'after' ? fails('gh: HTTP 502') : says(JSON.stringify({ data }))
  }
  const exec: typeof Exec.Service = {
    run: (command, args, { input }) =>
      Effect.sync(() =>
        command === 'gh' ? gh(args, input ?? '') : says(GIT.find(([name]) => args.includes(name))?.[1] ?? ''),
      ),
  }

  const gitHub = makeGitHub()
  const read = Effect.gen(function* () {
    const found = yield* gitHub.read('/shop', 12)
    assert(found._tag === 'Found')
    const { pullRequest } = found
    const open = threads.filter(({ isResolved }) => !isResolved)
    assert.deepStrictEqual(
      pullRequest.threads.map(({ comments, id }) => [id, comments.at(-1)?.id]),
      open.map(({ comments, id }) => [id, comments.nodes.at(-1)?.id]),
    )
    return pullRequest
  }).pipe(Effect.provideService(Exec, exec))
  let shown: PullRequest = yield* read
  /** What the user does. Tells whether the app says that it worked, and what happened on GitHub. */
  const press = Effect.fnUntraced(function* (action: PullRequestAction) {
    const before = done.length
    const { _tag } = yield* gitHub.change('/shop', 12, action).pipe(Effect.provideService(Exec, exec), Effect.result)
    return [_tag === 'Success', done.slice(before)] as const
  })
  /** The box is emptied if it arrived, and only then. */
  const send = Effect.fnUntraced(function* (action: (body: string) => PullRequestAction) {
    // Often the same words.
    const [isSent, did] = yield* press(action(roll(2) === 0 ? 'Done.' : `Because ${++count}`))
    assert.lengthOf(did, isSent ? 1 : 0)
  })

  const doSomething = Effect.fnUntraced(function* () {
    const thread = shown.threads[roll(shown.threads.length || 1)]
    const seen = { reviewThread: thread?.id ?? '', lastComment: thread?.comments.at(-1)?.id ?? null }
    const { base: into, headSha } = shown
    switch (roll(14)) {
      // The others.
      case 0: {
        const more = Array.from({ length: 1 + roll(3) * 20 }, () => said('ben', 'And?'))
        return threads[roll(threads.length)]?.comments.nodes.push(...more)
      }
      case 1:
        return threads.push(threadOf(false), ...Array.from({ length: roll(3) * 60 }, () => threadOf(true)))
      case 2:
        base = base === 'main' ? 'parent' : 'main'
        return
      case 3:
        sha = `${roll(3)}`.repeat(40)
        return
      case 4:
        return runs.set(1 + roll(3), roll(2) === 0)
      case 5:
        trouble = roll(2) === 0 ? 'after' : 'before'
        return
      // The user.
      case 6:
      case 7:
        return thread && (yield* send((body) => ({ _tag: 'Reply', ...seen, body })))
      case 8:
        return yield* send((body) =>
          roll(2) === 0
            ? { _tag: 'Review', verdict: 'approve', body: '', headSha, comments: [] }
            : { _tag: 'Review', verdict: 'comment', body, headSha, comments: [] },
        )
      case 9: {
        const [, [did]] = yield* press({ _tag: 'Resolve', ...seen })
        const newest = thread?.comments.findLast(({ from }) => from !== 'user')?.id
        return did && assert.strictEqual(did, `resolve ${thread?.id} after ${newest}`)
      }
      case 10: {
        const [, did] = yield* press({ _tag: 'Merge', method: 'squash', base: into, headSha, auto: false })
        return assert.deepStrictEqual(did, base === into && sha === headSha ? [`merge ${sha} into ${into}`] : [])
      }
      case 11: {
        const over = [...runs].flatMap(([run, isOver]) => (isOver ? [`run ${run}`] : []))
        const did = yield* press({ _tag: 'RunAgain', runs: [...runs.keys()] })
        return assert.deepStrictEqual(did, [over.length === runs.size, over])
      }
      default:
        shown = yield* read
    }
  })
  for (let at = 0; at < 150; at++) yield* doSomething()
})

it.effect.each([1, 2, 3, 4, 5, 6, 7, 8])('does on GitHub what the user saw and said, once: %s', play)
