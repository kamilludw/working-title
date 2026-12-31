import { describe, expect, it } from 'vitest'
import {
  type Ahead,
  chatsToArchive,
  isTextOf,
  type Known,
  lately,
  nameOwn,
  OFF,
  whatIsDue,
} from '../src/renderer/clearing.ts'
import { type Thread, ThreadId, type Workspace } from '../src/shared/domain.ts'
import type { ListedWorktree, WorktreeState } from '../src/shared/rpc/worktrees.ts'

const DAY = 24 * 60 * 60_000
const PATH = '/shop-prices'
const id = (name: string) => ThreadId.make(name)
const worktree = { path: PATH, branch: 'prices', fixed: null, gone: false } as ListedWorktree
const state: WorktreeState = {
  ...{ loss: { files: 0, commits: 0, repositories: 0 }, ahead: 0, behind: 0, merged: true },
  ...{ unpushed: 0, committedAt: 0, ignored: [] },
}
const chat = (name: string, rest: object = {}) =>
  ({
    ...{ id: id(name), projectId: 'shop', worktree: { path: PATH, base: null }, archived: false, pinned: false },
    ...{ unread: null, background: [], timer: null, queue: [], state: { _tag: 'Idle' }, moveLine: null },
    ...rest,
  }) as unknown as Thread
const NOTHING: Ahead = {
  ...{
    followUps: [],
    lookouts: [],
    terminals: [],
    forks: [],
    groups: [],
    secondAnswers: [],
    setAside: [],
    onScreen: [],
  },
  hasUnsent: () => false,
}
const HERE = { projectId: 'shop', worktree: null }
const known = (threads: ReadonlyArray<Thread>, rest: Partial<Known> = {}): Known => ({
  all: {
    projects: [{ id: 'shop', path: '/shop' }] as unknown as Workspace['projects'],
    threads,
  },
  ...{ making: [], state, hasUnsaved: false },
  ...rest,
})
const decide = (threads: ReadonlyArray<Thread>, ahead: object = {}, rest: Partial<Known> = {}) =>
  chatsToArchive(worktree, known(threads, rest), { ...NOTHING, ...ahead })

it('names three of what only a worktree has, and how much is in a folder', () => {
  const file = (path: string) => ({ path, files: 1, repo: false })
  expect(nameOwn([{ path: 'outputs/', files: 12, repo: false }, file('.env.local')])).toBe(
    'outputs/ (12 files), .env.local',
  )
  expect(nameOwn([{ path: 'runs/', files: 1001, repo: true }, file('a/')])).toBe(
    'runs/ (over 1,000 files and a repo), a/ (1 file)',
  )
  // One that can't be read has no number.
  expect(nameOwn([{ path: 'shut/', files: 0, repo: false }])).toBe('shut/')
  expect(nameOwn(['1', '2', '3', '4', '5'].map(file))).toBe('1, 2, 3 and 2 more')
  expect(nameOwn(Array.from({ length: 100 }, () => file('log')))).toBe('log, log, log and many more')
})

describe('a merged worktree', () => {
  it('goes with its chats, also those of another project, and an archived one stays as it is', () => {
    expect(decide([])).toEqual([])
    expect(
      decide([
        chat('one'),
        chat('two', { projectId: 'other' }),
        chat('old', { archived: true, unread: 1, pinned: true }),
        chat('elsewhere', { worktree: null, pinned: true }),
      ]),
    ).toEqual(['one', 'two'])
  })
  it('stays by whatever keeps it from being ticked in Clean up', () => {
    const keeps = (it: Partial<ListedWorktree>, rest: Partial<Known> = {}) =>
      chatsToArchive({ ...worktree, ...it }, known([], rest), NOTHING)
    expect(keeps({})).toEqual([])
    for (const fixed of ['main', 'project', 'parent', 'locked'] as const) expect(keeps({ fixed })).toBeNull()
    expect(keeps({}, { state: { ...state, merged: false } })).toBeNull()
    expect(keeps({}, { state: { ...state, loss: { ...state.loss, commits: 1 } } })).toBeNull()
    expect(keeps({}, { state: null })).toBeNull()
    expect(keeps({}, { state: { ...state, ignored: [{ path: '.env', files: 1, repo: false }] } })).toBeNull()
    // It can't be told.
    expect(keeps({}, { state: { ...state, ignored: null } })).toBeNull()
    expect(keeps({}, { hasUnsaved: true })).toBeNull()
    expect(keeps({}, { making: [PATH] })).toBeNull()
  })
  it('stays for a chat there that is not over', () => {
    for (const rest of [
      { pinned: true },
      { unread: 5 },
      { state: { _tag: 'Running' } },
      { state: { _tag: 'Idle', checking: 'check' } },
      { state: { _tag: 'Idle', asks: 5 } },
      { state: { _tag: 'Failed', triesAgain: true } },
      { queue: [{}] },
      { timer: { at: Date.now() + DAY } },
      // A command that Claude left running, for up to a day.
      { background: [{ id: 'server' }] },
    ])
      expect(decide([chat('one', rest)]), JSON.stringify(rest)).toBeNull()
    expect(decide([chat('one')], { onScreen: ['one'] })).toBeNull()
    expect(decide([chat('one')], { hasUnsent: (other: string) => other === 'one' })).toBeNull()
  })
  it('stays for what an agent set aside there until the user has seen it', () => {
    const aside = (isShown: boolean) => ({
      setAside: [{ threadId: 'one', projectId: 'shop', title: 'a', text: 'b', isShown }],
    })
    expect(decide([chat('one')], aside(false))).toBeNull()
    expect(decide([chat('one')], aside(true))).toEqual(['one'])
    expect(decide([chat('two')], aside(false))).toEqual(['two'])
  })
  it('stays for a follow-up, also in the archive', () => {
    const followUps = [{ threadId: 'one', text: 'go on', at: 1 }]
    expect(decide([chat('one')], { followUps })).toBeNull()
    expect(decide([chat('one', { archived: true })], { followUps })).toBeNull()
    expect(decide([chat('two')], { followUps })).toEqual(['two'])
  })
  it('stays while a script keeps an eye on something in it, also for a chat that left', () => {
    const lookout = (next: number | null, stays: object | null) => ({ lookouts: [{ threadId: 'one', next, stays }] })
    const left = chat('one', { worktree: null })
    expect(decide([chat('one')], lookout(1, null))).toBeNull()
    expect(decide([chat('one', { archived: true })], lookout(1, null))).toBeNull()
    expect(decide([left], lookout(1, { ...HERE, worktree: PATH }))).toBeNull()
    expect(decide([left], lookout(null, { ...HERE, worktree: PATH }))).toEqual([])
    expect(decide([left], lookout(1, HERE))).toEqual([])
  })
  it('stays while a chat that moved away can come back, or is asked to go there', () => {
    const from = { projectId: 'shop', worktree: { path: PATH, base: null } }
    const left = (moveLine: object) => decide([chat('one', { worktree: { path: '/other', base: null }, moveLine })])
    expect(left({ _tag: 'Moved', from, waits: false })).toBeNull()
    expect(left({ _tag: 'Moved', from: HERE, waits: false })).toEqual([])
    expect(left({ _tag: 'Asks', folder: `${PATH}/src`, repo: '/shop', waits: false })).toBeNull()
    expect(left({ _tag: 'Asks', folder: `${PATH}-2`, repo: '/shop', waits: false })).toEqual([])
  })
  it('stays while a fork can be merged, on either side, and while an answer is to be compared', () => {
    const [main, fork] = [chat('main', { worktree: null }), chat('fork')]
    const forks = [{ threadId: 'fork', main: 'main' }]
    expect(decide([main, fork], { forks })).toBeNull()
    expect(decide([chat('main'), chat('fork', { worktree: null })], { forks })).toBeNull()
    expect(decide([main, chat('fork', { archived: true })], { forks })).toBeNull()
    expect(decide([fork], { forks })).toEqual(['fork'])
    expect(decide([main, fork], { groups: [['main', 'fork']] })).toBeNull()
    expect(decide([fork], { groups: [['main', 'fork']] })).toEqual(['fork'])
    // The second answer is given in a chat of the archive.
    const hidden = chat('hidden', { archived: true })
    const secondAnswers = [{ threadId: 'hidden', main: 'main', isAnswered: true }]
    expect(decide([main, hidden], { secondAnswers })).toBeNull()
    expect(decide([hidden], { secondAnswers })).toEqual([])
  })
  it('stays while a terminal or dev server is open there', () => {
    expect(decide([], { terminals: [{ root: `${PATH}/web` }] })).toBeNull()
    expect(decide([], { terminals: [{ root: `${PATH}-2` }] })).toEqual([])
  })
})

it('knows by its key what the user wrote in a chat', () => {
  for (const key of ['draft-t1', 'set-aside-t1', 'review-t1', 'commit-p/t1', 'pr-p/t1/main', 'answers-t1'])
    expect(isTextOf(id('t1'), key), key).toBe(true)
  for (const key of ['draft-t2', 'seen-t1', 'reviewed-t1', 'findings-t1 item'])
    expect(isTextOf(id('t1'), key), key).toBe(false)
})

it('is due once a day, and waits a day when the clock may have been set', () => {
  const now = 100 * DAY
  const due = (last: number, on = true) => whatIsDue({ ...OFF, on, last }, now)
  expect(due(now - DAY, false)).toBe('nothing')
  expect(due(now - DAY + 1)).toBe('nothing')
  expect(due(now - DAY)).toBe('clear')
  expect(due(now - 3 * DAY)).toBe('note')
  expect(due(now + 1)).toBe('note')
  const cleared = [
    { name: 'new', at: now - 29 * DAY },
    { name: 'old', at: now - 30 * DAY },
  ]
  expect(lately({ ...OFF, cleared }, now).map(({ name }) => name)).toEqual(['new'])
})
