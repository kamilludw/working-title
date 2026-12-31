import { Effect } from 'effect'
import { ItemId, type ThreadId } from '../../shared/domain.ts'
import { Commit, diffSizeOf, type ReviewStart, type SinceReview } from '../../shared/rpc/git.ts'
import { parseDiff } from './changes.ts'
import { findCheckpoint, keepFor, placeOf, QUIET, readAbout, refOf, snapshot } from './checkpoints.ts'
import { git, tryGit } from './git.ts'
import { readStopped } from './stopped.ts'

const UNSURE: SinceReview = { _tag: 'Unsure' }
/** What the snapshots for the reviewer are kept under, next to those of the chat's messages. */
const KEPT = 'review '
const MOST_STEPS = 1_000

/** The snapshot that the last request was about. Null when it is gone, or of another folder. */
const findStart = Effect.fnUntraced(function* (root: string, thread: ThreadId, since: ReviewStart) {
  if (since._tag === 'Message') return yield* findCheckpoint(root, thread, since.id)
  const { code, stdout } = yield* tryGit(
    ['log', '-1', '--no-show-signature', '--format=%H%n%B', `${since.commit}^{commit}`],
    { cwd: root },
  )
  const [commit = '', ...message] = stdout.trimEnd().split('\n')
  const about = code === 0 ? yield* Effect.orElseSucceed(readAbout(message.join('\n')), () => null) : null
  return about?.root === root ? { commit, at: about.at ?? null } : null
})

/**
 * Whether only commits made here led from `start` to where the folder is now. By git's own log of that: a merge base
 * with the main branch says the same after a rebase onto it, but on the main branch it moves with each push too.
 */
const isOwnWork = Effect.fnUntraced(function* (root: string, start: string, head: string) {
  // What a merge brings is in the folder before it is in the log.
  if (yield* readStopped(root, { branch: null, commit: head, conflicted: [] })) return false
  if (start === head) return true
  const args = ['log', '-g', `-n${MOST_STEPS}`, '--no-show-signature', '--format=%H %gs', 'HEAD', '--']
  const { stdout } = yield* tryGit(args, { cwd: root })
  const all = stdout.split('\n').map((line) => ({ commit: line.slice(0, start.length), did: line.slice(start.length) }))
  // The newest first, up to when it was last at the start.
  const steps = all.slice(0, all.findIndex(({ commit }) => commit === start) + 1)
  for (let at = 0; at >= 0; ) {
    const step = steps[at]
    if (!step) return false
    if (step.commit === start) return true
    if (/^ commit( \(amend\))?: /.test(step.did)) at++
    // As when a branch is made or come back to: what counts is how the folder first got there.
    else at = steps.findIndex(({ commit }, older) => older > at && commit === step.commit)
  }
  return false
})

/** Keeps only these of the snapshots that were made for the reviewer. */
const keepOnly = Effect.fnUntraced(function* (root: string, thread: ThreadId, from: string, to: string) {
  yield* keepFor(root, thread, ItemId.make(`${KEPT}${to}`), to)
  const args = ['for-each-ref', '--format=%(objectname) %(refname)', `${refOf(thread, ItemId.make(KEPT))}*`]
  const others = (yield* git(args, { cwd: root })).split('\n').flatMap((line) => {
    const [commit = '', ref] = line.split(' ')
    return ref === undefined || commit === from || commit === to ? [] : [`delete ${ref}\n`]
  })
  if (others.length > 0) yield* git([...QUIET, 'update-ref', '--stdin'], { cwd: root, input: others.join('') })
})

/** What is new in a folder since a review was asked for in the chat `thread`, as two snapshots that `git diff` can compare. */
export const seeSince = Effect.fn('seeSince')(function* (cwd: string, thread: ThreadId, since: ReviewStart) {
  const place = yield* placeOf(cwd)
  const first = place && (yield* findStart(place.root, thread, since))
  if (!place || !first) return UNSURE
  const { at, commit: from } = first
  const { head, root } = place
  const { commit: to } = yield* snapshot(place)
  const names = yield* git(['rev-parse', `${from}^{tree}`, `${to}^{tree}`, `${from}^`], { cwd: root })
  const [before, now, start = ''] = names.split('\n')
  if (before === now) return { _tag: 'Same' } satisfies SinceReview
  if (!(yield* isOwnWork(root, start, head))) return UNSURE
  yield* keepOnly(root, thread, from, to)
  const options = ['--raw', '--numstat', '-z', '-M', '--no-ext-diff', '--no-textconv']
  const files = parseDiff(yield* git(['diff', ...options, from, to, '--'], { cwd: root }))
  return {
    _tag: 'New',
    from: Commit.make(from),
    to: Commit.make(to),
    at,
    size: diffSizeOf([{ files, unlisted: 0 }]),
  } satisfies SinceReview
})
