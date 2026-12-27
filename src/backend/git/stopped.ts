import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Effect } from 'effect'
import { Rejected } from '../../shared/rejected.ts'
import type { Stopped } from '../../shared/rpc/git.ts'
import { gitDirOf, hasTables } from '../worktrees/head.ts'
import { tryGit } from './git.ts'

/** Read from files, as asking git would cost a process each time the changes are read. `root` is the top folder. */
export const gitDirAt = (root: string) =>
  Effect.tryPromise({ try: () => gitDirOf(root), catch: () => new Rejected({ message: 'Could not read .git.' }) })

/** Those that git keeps as it keeps branches. */
const MARKS = new Set(['AUTO_MERGE', 'CHERRY_PICK_HEAD', 'MERGE_AUTOSTASH', 'REBASE_HEAD', 'REVERT_HEAD'])
/** What git notes down while it is at something. Null when it isn't there. */
export const readNote = Effect.fnUntraced(function* (gitDir: string, name: string) {
  const text = yield* Effect.promise(() => readFile(join(gitDir, name), 'utf8').catch(() => null))
  if (text !== null) return text.trim()
  if (!MARKS.has(name) || !(yield* Effect.promise(() => hasTables(gitDir)))) return null
  const { stdout } = yield* tryGit([`--git-dir=${gitDir}`, 'rev-parse', '--verify', '--quiet', name], { cwd: gitDir })
  return stdout.trim() || null
})

const short = (commit: string) => commit.slice(0, 7)
/** A branch that is at this commit, not `except`. */
const nameOf = Effect.fnUntraced(function* (root: string, commit: string, except: string | null) {
  const { stdout } = yield* tryGit(
    ['for-each-ref', `--points-at=${commit}`, '--format=%(refname)', 'refs/remotes', 'refs/heads'],
    { cwd: root },
  )
  const names = stdout
    .split('\n')
    .filter((ref) => ref !== '' && !ref.endsWith('/HEAD') && ref !== `refs/heads/${except}`)
    .map((ref) => ref.replace(/^refs\/(heads|remotes)\//, ''))
  // Of what is on a server, the main branch is the likely one.
  return names.find((name) => /\/(main|master)$/.test(name)) ?? names[0] ?? short(commit)
})
const describe = Effect.fnUntraced(function* (root: string, commit: string) {
  const { stdout } = yield* tryGit(
    ['log', '-1', '--no-show-signature', '--format=%s', '--end-of-options', commit, '--'],
    {
      cwd: root,
    },
  )
  return { name: short(commit), subject: stdout.trim() }
})

/** Where the branch was before what is stopped began. Git's own notes also know that after a restart. */
export const readBefore = Effect.fnUntraced(function* (
  root: string,
  kind: Stopped['kind'],
  here: { readonly branch: string | null; readonly commit: string | null },
) {
  if (kind === 'merge' || kind === 'apply') return here
  const gitDir = yield* gitDirAt(root)
  const note = (name: string) => readNote(gitDir, name)
  // Only there when it is about several commits.
  if (kind !== 'rebase') return { ...here, commit: (yield* note('sequencer/head')) ?? here.commit }
  const folder = (yield* note('rebase-merge/onto')) === null ? 'rebase-apply' : 'rebase-merge'
  const name = yield* note(`${folder}/head-name`)
  return {
    branch: name?.startsWith('refs/heads/') ? name.slice('refs/heads/'.length) : null,
    commit: yield* note(`${folder}/orig-head`),
  }
})

/** Null when git waits for nothing. Also sees what an agent or a terminal began. */
export const readStopped = Effect.fnUntraced(function* (
  root: string,
  status: {
    readonly branch: string | null
    readonly commit: string | null
    readonly conflicted: ReadonlyArray<string>
  },
) {
  const gitDir = yield* gitDirAt(root)
  const note = (name: string) => readNote(gitDir, name)
  const here = status.branch ?? (status.commit === null ? 'HEAD' : short(status.commit))

  for (const [folder, at, of] of [
    ['rebase-merge', 'msgnum', 'end'],
    ['rebase-apply', 'next', 'last'],
  ] as const) {
    const onto = yield* note(`${folder}/onto`)
    if (onto === null) continue
    const [head, original, picked, step, steps] = yield* Effect.all([
      note(`${folder}/head-name`),
      note(`${folder}/orig-head`),
      note('REBASE_HEAD'),
      note(`${folder}/${at}`),
      note(`${folder}/${of}`),
    ])
    const branch = head?.startsWith('refs/heads/') ? head.slice('refs/heads/'.length) : null
    return {
      kind: 'rebase',
      current: yield* nameOf(root, onto, branch),
      incoming: branch ?? short(original ?? 'HEAD'),
      commit: picked === null ? null : yield* describe(root, picked),
      step: step === null || steps === null ? null : { at: Number(step), of: Number(steps) },
    } satisfies Stopped
  }

  const merged = yield* note('MERGE_HEAD')
  if (merged !== null) {
    const said = /^Merge (?:remote-tracking )?(?:branch|tag|commit) '([^'\n]+)'/.exec((yield* note('MERGE_MSG')) ?? '')
    const [first = ''] = merged.split('\n')
    const incoming = said?.[1] ?? (yield* nameOf(root, first, status.branch))
    return { kind: 'merge', current: here, incoming, commit: null, step: null } satisfies Stopped
  }

  for (const [kind, name] of [
    ['cherryPick', 'CHERRY_PICK_HEAD'],
    ['revert', 'REVERT_HEAD'],
  ] as const) {
    const picked = yield* note(name)
    if (picked === null) continue
    const commit = yield* describe(root, picked)
    const incoming = kind === 'revert' ? `Before ${commit.name}` : commit.name
    return { kind, current: here, incoming, commit, step: null } satisfies Stopped
  }

  if (status.conflicted.length === 0) return null
  return { kind: 'apply', current: here, incoming: 'Applied changes', commit: null, step: null } satisfies Stopped
})

/** Why something else has to wait. Of a stash's conflicts there is nothing to finish or abort. */
export const unfinished = ({ kind }: Stopped) =>
  new Rejected({
    message: kind === 'apply' ? 'Solve and stage the conflicts first.' : 'Finish or abort what is going on first.',
  })
