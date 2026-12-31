import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout } from 'node:timers/promises'
import { assert, describe, it } from '@effect/vitest'
import { Clock, Effect, Option, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { overviewHandlers } from '../src/backend/overview/handlers.ts'
import { PUSH_IT } from '../src/shared/asks.ts'
import type { ThreadId } from '../src/shared/domain.ts'
import { setup } from './careSetup.ts'
import { checkRun, checksOf, type FakeGh, PASSED, rawPullRequest, reviewThread } from './fakeGh.ts'
import { asBefore } from './oldDatabase.ts'
import { sleepingMac } from './sleeping.ts'

/** How often it asked for the pull request, not counting which repo it is: that is remembered between tests. */
const looksOf = (gitHub: FakeGh) => gitHub.calls().filter(({ args }) => args[0] !== 'repo').length

describe('a chat that looks after its pull request', () => {
  const broken = (sha: string) =>
    rawPullRequest({ headRefOid: sha.repeat(40), commits: checksOf([checkRun('unit', 'FAILURE')]) })

  it.live(
    'hears once what is new, also after a restart, and nothing changes on GitHub',
    () =>
      Effect.gen(function* () {
        const { gitHub, launch } = yield* setup
        gitHub.set({ pullRequests: [broken('a')], failedLog: 'expected 2' })
        const first = yield* launch
        const id = yield* first.newThread
        const other = yield* first.newThread
        yield* first.care.LookAfter({ threadId: id, pullRequest: 12 })
        yield* first.until(first.story(id), (all) => all.length > 0)
        const [message] = yield* first.itemsOf(id)
        assert(message?.content._tag === 'UserMessage')
        assert.strictEqual(message.content.by, 'pullRequest')
        assert.include(message.content.text, 'expected 2')
        const refused = yield* Effect.flip(first.care.LookAfter({ threadId: other, pullRequest: 12 }))
        assert.include(refused.message, 'already')
        // One in the archive doesn't look, so it is in nobody's way.
        const archived = yield* first.newThread
        yield* first.threads.archive(id, true)
        yield* first.care.LookAfter({ threadId: archived, pullRequest: 12 })
        assert.isNull((yield* first.state).threads[id]?.pullRequest)
        yield* first.care.LookAfter({ threadId: archived, pullRequest: null })
        yield* first.threads.archive(id, false)
        yield* first.care.LookAfter({ threadId: id, pullRequest: 12 })
        yield* first.quit

        const asked = looksOf(gitHub)
        const next = yield* launch
        assert.strictEqual((yield* next.state).threads[id]?.pullRequest, 12)
        // It has looked again.
        yield* next.until(
          Effect.sync(() => looksOf(gitHub)),
          (looks) => looks > asked,
        )
        gitHub.set({ pullRequests: [rawPullRequest({ state: 'MERGED' })] })
        yield* next.care.LookAfter({ threadId: id, pullRequest: 12 })
        const story = yield* next.lastly(id, '#12 was merged')
        // The user may not have been there when it was.
        yield* next.until(next.threads.findThread(id), ({ unread }) => unread !== null)
        assert.strictEqual(story.filter((what) => what === 'pullRequest').length, 1)
        assert.isNull((yield* next.state).threads[id]?.pullRequest)
        assert.deepStrictEqual(gitHub.changes(), [])
        yield* next.quit
      }),
    120_000,
  )

  it.live(
    'hears once that it was merged or closed, with the next message, also after a restart',
    () =>
      Effect.gen(function* () {
        const { gitHub, launch } = yield* setup
        const lastReply = (app: Effect.Success<typeof launch>, id: ThreadId) =>
          Effect.map(app.itemsOf(id), (all) => {
            const last = all.findLast(({ content }) => content._tag === 'AgentMessage')?.content
            return last?._tag === 'AgentMessage' ? last.text : ''
          })
        for (const state of ['MERGED', 'CLOSED']) {
          gitHub.set({ pullRequests: [rawPullRequest({ headRefName: 'fix/limits', state })] })
          const first = yield* launch
          const id = yield* first.newThread
          yield* first.threads.sendTurn(id, 'hello')
          yield* first.idle(id)
          yield* first.care.LookAfter({ threadId: id, pullRequest: 12 })
          yield* first.lastly(id, 'no longer looked after')
          yield* first.quit

          const next = yield* launch
          assert.strictEqual((yield* next.story(id)).filter((what) => what === 'user').length, 1)
          yield* next.threads.sendTurn(id, 'hello')
          yield* next.idle(id)
          const line = `Pull request #12 (fix/limits) was ${state.toLowerCase()}. New commits on that branch are not in it.`
          assert.include(yield* lastReply(next, id), line)
          yield* next.threads.sendTurn(id, 'hello')
          yield* next.idle(id)
          assert.notInclude(yield* lastReply(next, id), 'Pull request')
          yield* next.quit
        }
      }),
    120_000,
  )

  it.live(
    'is not told that it was closed once it is looked after again',
    () =>
      Effect.gen(function* () {
        const { gitHub, launch } = yield* setup
        const { care, idle, itemsOf, lastly, newThread, quit } = yield* launch
        const id = yield* newThread
        gitHub.set({ pullRequests: [rawPullRequest({ state: 'CLOSED' })] })
        yield* care.LookAfter({ threadId: id, pullRequest: 12 })
        yield* lastly(id, 'was closed')
        gitHub.set({ pullRequests: [broken('a')], failedLog: 'expected 2' })
        yield* care.LookAfter({ threadId: id, pullRequest: 12 })
        yield* lastly(id, 'pullRequest')
        yield* idle(id)
        const reply = (yield* itemsOf(id)).findLast(({ content }) => content._tag === 'AgentMessage')?.content
        assert(reply?._tag === 'AgentMessage')
        assert.include(reply.text, 'expected 2')
        assert.notInclude(reply.text, 'was closed')
        yield* quit
      }),
    120_000,
  )

  it.live(
    'stops once its chat goes on in a new worktree, and says so',
    () =>
      Effect.gen(function* () {
        const { folder, git, gitHub, launch } = yield* setup
        gitHub.set({ pullRequests: [rawPullRequest()] })
        const { care, idle, lastly, newThread, quit, state, threads } = yield* launch
        const id = yield* newThread
        yield* threads.sendTurn(id, 'hello')
        yield* idle(id)
        yield* care.LookAfter({ threadId: id, pullRequest: 12 })
        const path = `${folder}-next`
        git('worktree', 'add', '-qb', 'next', path)
        yield* threads.prepareWorktree(
          id,
          () => Effect.succeed({ worktree: { path, base: 'basket' }, notices: [] }),
          true,
        )
        const story = yield* lastly(id, 'Now works in shop-next.')
        const line = 'Pull request #12 is no longer looked after, as this chat goes on with another branch.'
        assert.include(story, line)
        assert.isNull((yield* state).threads[id]?.pullRequest)
        yield* quit
      }),
    120_000,
  )

  it.live(
    'does not make its chat unread for a merge that it has told of',
    () =>
      Effect.gen(function* () {
        const { gitHub, launch } = yield* setup
        const { care, context, idle, lastly, newThread, projectId, quit, threads } = yield* launch
        const id = yield* newThread
        yield* threads.sendTurn(id, 'hello')
        yield* idle(id)
        const overview = yield* overviewHandlers.pipe(Effect.provide(context))
        const look = overview.ReadBranchPullRequests({ places: [{ projectId, threadId: null }] })
        gitHub.set({ pullRequests: [rawPullRequest({ commits: PASSED })] })
        yield* look
        gitHub.set({ pullRequests: [rawPullRequest({ state: 'MERGED' })] })
        yield* threads.look([id], true)
        yield* care.LookAfter({ threadId: id, pullRequest: 12 })
        yield* lastly(id, 'was merged')
        yield* threads.look([], true)
        yield* look
        assert.isNull((yield* threads.findThread(id)).unread)
        yield* quit
      }).pipe(Effect.scoped),
    120_000,
  )

  it.live(
    'says once that a check takes far too long, and asks GitHub how long it usually takes only then',
    () =>
      Effect.gen(function* () {
        const { gitHub, launch } = yield* setup
        const running = (minutes: number, sha = 'a') =>
          rawPullRequest({
            headRefOid: sha.repeat(40),
            commits: checksOf([
              checkRun('e2e', null, { startedAt: new Date(Date.now() - minutes * 60_000).toISOString() }),
            ]),
          })
        const asked = () => gitHub.calls().filter(({ input }) => input.includes('states: MERGED')).length
        const took9 = checksOf([checkRun('e2e', 'SUCCESS', { completedAt: '2026-12-23T15:09:00Z' })])
        gitHub.set({ pullRequests: [running(3)], merged: [took9, took9, took9] })
        const { care, lastly, newThread, quit, story, until } = yield* launch
        const id = yield* newThread
        const look = Effect.gen(function* () {
          const before = looksOf(gitHub)
          yield* care.LookAfter({ threadId: id, pullRequest: 12 })
          yield* until(
            Effect.sync(() => looksOf(gitHub)),
            (looks) => looks > before,
          )
          yield* Effect.promise(() => setTimeout(500))
        })
        yield* look
        assert.strictEqual(asked(), 0)
        const line = 'Pull request #12: CI / e2e has run for 21 min, usually 9. It may hang.'
        gitHub.set({ pullRequests: [running(21)] })
        yield* care.LookAfter({ threadId: id, pullRequest: 12 })
        yield* lastly(id, line)
        yield* look
        assert.deepStrictEqual(yield* story(id), [line])
        gitHub.set({ pullRequests: [running(21, 'b')] })
        yield* care.LookAfter({ threadId: id, pullRequest: 12 })
        yield* until(story(id), (all) => all.length === 2)
        assert.strictEqual(asked(), 1)
        yield* quit
      }),
    120_000,
  )

  it.live(
    'hears nothing more of a check that the user sent it, but of the next one',
    () =>
      Effect.gen(function* () {
        const { gitHub, launch } = yield* setup
        const url = 'https://ci.example.com/1'
        const failing = (...names: ReadonlyArray<string>) =>
          rawPullRequest({ commits: checksOf(names.map((name) => checkRun(name, 'FAILURE', { detailsUrl: url }))) })
        gitHub.set({ pullRequests: [failing('unit')], failedLog: 'expected 2' })
        const { care, idle, itemsOf, lastly, newThread, quit, story, threads, until } = yield* launch
        const id = yield* newThread
        yield* threads.sendTurn(id, `Fix the failing check “CI / unit” of pull request #12.\n\n${url}\n\n${PUSH_IT}`)
        yield* idle(id)
        const before = looksOf(gitHub)
        yield* care.LookAfter({ threadId: id, pullRequest: 12 })
        yield* until(
          Effect.sync(() => looksOf(gitHub)),
          (looks) => looks > before,
        )
        yield* Effect.promise(() => setTimeout(500))
        assert.deepStrictEqual(yield* story(id), ['user'])
        gitHub.set({ pullRequests: [failing('unit', 'lint')] })
        // Rather than waiting for the next look.
        yield* care.LookAfter({ threadId: id, pullRequest: 12 })
        yield* lastly(id, 'pullRequest')
        const last = (yield* itemsOf(id)).findLast(({ content }) => content._tag === 'UserMessage')
        assert(last?.content._tag === 'UserMessage')
        assert.include(last.content.text, 'CI / lint')
        assert.notInclude(last.content.text, 'CI / unit')
        yield* quit
      }),
    120_000,
  )

  it.live(
    'hears nothing more of a comment that the user sent it, whoever answers there later',
    () =>
      Effect.gen(function* () {
        const { folder, gitHub, launch } = yield* setup
        const discussing = (...comments: ReadonlyArray<readonly ['User' | 'Bot', string]>) => {
          const nodes = comments.map(([__typename, id]) => ({
            ...{ id, body: `${id}?`, author: { login: 'ben', __typename }, authorAssociation: 'MEMBER' },
            ...{ createdAt: '2026-12-23T14:00:00Z', diffHunk: '' },
          }))
          gitHub.set({
            pullRequests: [rawPullRequest({ reviewThreads: { nodes: [reviewThread({ comments: { nodes } })] } })],
          })
        }
        const { care, idle, itemsOf, lastly, newThread, quit, story, threads, until } = yield* launch
        const id = yield* newThread
        const look = Effect.gen(function* () {
          const before = looksOf(gitHub)
          yield* care.LookAfter({ threadId: id, pullRequest: 12 })
          yield* until(
            Effect.sync(() => looksOf(gitHub)),
            (looks) => looks > before,
          )
          yield* Effect.promise(() => setTimeout(500))
        })
        discussing(['User', 'c1'])
        yield* threads.sendTurn(id, `\`src/basket.ts:3\`\n\`\`\`text\n@ben: c1?\n\`\`\`\n\n${PUSH_IT}`)
        yield* idle(id)
        yield* look
        // It knows the comment by its text, so it has to have noted it before somebody answers.
        const noted = Effect.sync(() => {
          const db = new DatabaseSync(join(folder, '..', 'data.db'))
          const row = db.prepare('SELECT pullRequest FROM care WHERE threadId = ?').get(id)
          db.close()
          return JSON.parse(String(row?.pullRequest)).seen
        })
        yield* until(noted, (seen) => seen.length > 0)
        discussing(['User', 'c1'], ['Bot', 'c2'])
        yield* look
        assert.deepStrictEqual(yield* story(id), ['user'])
        discussing(['User', 'c1'], ['Bot', 'c2'], ['User', 'c3'])
        yield* look
        yield* lastly(id, 'pullRequest')
        const last = (yield* itemsOf(id)).findLast(({ content }) => content._tag === 'UserMessage')
        assert(last?.content._tag === 'UserMessage')
        assert.include(last.content.text, 'c3?')
        assert.notInclude(last.content.text, 'c1?')
        yield* quit
      }),
    120_000,
  )

  it.live(
    'hears what a bot says of the code once the user says yes, in this project, and not in the code of a fork',
    () =>
      Effect.gen(function* () {
        const { folder, git, gitHub, launch } = yield* setup
        const by = (id: string, author: object) => {
          const comment = { id, body: `${id}?`, author, authorAssociation: 'NONE', createdAt: '2026-12-23T14:00:00Z' }
          return reviewThread({ id: `thread ${id}`, comments: { nodes: [{ ...comment, diffHunk: '' }] } })
        }
        const BOT = { login: 'lint', __typename: 'Bot' }
        const begun = (...nodes: ReadonlyArray<unknown>) =>
          gitHub.set({ pullRequests: [rawPullRequest({ reviewThreads: { nodes } })] })
        begun(by('c1', BOT), by('c2', { login: 'lint', __typename: 'User' }))
        const first = yield* launch
        const id = yield* first.newThread
        const look = Effect.fnUntraced(function* ({ care, until }: typeof first) {
          const before = looksOf(gitHub)
          yield* care.LookAfter({ threadId: id, pullRequest: 12 })
          yield* until(
            Effect.sync(() => looksOf(gitHub)),
            (looks) => looks > before,
          )
          yield* Effect.promise(() => setTimeout(500))
        })
        yield* look(first)
        const elsewhere = join(folder, '..', 'other')
        mkdirSync(elsewhere)
        const other = yield* first.threads.addProject(elsewhere)
        yield* first.care.HearBot({ projectId: other.id, bot: 'lint', on: true })
        yield* look(first)
        assert.deepStrictEqual(yield* first.story(id), [])

        // At once, rather than with the next look.
        yield* first.care.HearBot({ projectId: first.projectId, bot: 'lint', on: true })
        yield* first.lastly(id, 'pullRequest')
        const last = (yield* first.itemsOf(id)).findLast(({ content }) => content._tag === 'UserMessage')
        assert(last?.content._tag === 'UserMessage')
        assert.include(last.content.text, 'c1?')
        assert.notInclude(last.content.text, 'c2?')
        yield* first.idle(id)
        yield* first.quit

        const next = yield* launch
        assert.deepStrictEqual((yield* next.state).bots, { [next.projectId]: ['lint'], [other.id]: ['lint'] })
        begun(by('c3', BOT))
        yield* look(next)
        yield* next.until(next.story(id), (all) => all.length === 2)
        yield* next.idle(id)
        git('config', 'branch.basket.merge', 'refs/pull/12/head')
        begun(by('c4', BOT))
        yield* look(next)
        assert.lengthOf(yield* next.story(id), 2)
        yield* next.care.HearBot({ projectId: next.projectId, bot: 'lint', on: false })
        assert.deepStrictEqual((yield* next.state).bots[next.projectId], undefined)
        yield* next.quit
      }),
    120_000,
  )

  it.live(
    'hears of a check that was run again and failed again, and the user when it passes at last',
    () =>
      Effect.gen(function* () {
        const { git, gitHub, launch } = yield* setup
        git('update-ref', 'refs/remotes/origin/basket', 'HEAD')
        const run = (databaseId: number, conclusion: string | null) => {
          const completedAt = conclusion === null ? null : `2026-12-23T15:0${databaseId}:00Z`
          gitHub.set({
            pullRequests: [
              rawPullRequest({ commits: checksOf([checkRun('unit', conclusion, { databaseId, completedAt })]) }),
            ],
            failedLog: 'expected 2',
          })
        }
        const { care, idle, lastly, newThread, quit, story, until } = yield* launch
        const id = yield* newThread
        // Rather than waiting for the next look.
        const look = care.LookAfter({ threadId: id, pullRequest: 12 })
        run(1, 'FAILURE')
        yield* look
        yield* lastly(id, 'pullRequest')
        yield* idle(id)
        run(2, null)
        const before = gitHub.calls().length
        yield* look
        yield* until(
          Effect.sync(() => gitHub.calls().length),
          (calls) => calls > before,
        )
        yield* Effect.promise(() => setTimeout(500))
        assert.deepStrictEqual(yield* story(id), ['pullRequest'])
        run(2, 'FAILURE')
        yield* look
        yield* until(story(id), (all) => all.length > 1)
        yield* idle(id)
        run(3, 'SUCCESS')
        yield* look
        assert.deepStrictEqual(yield* lastly(id, 'all checks passed'), [
          'pullRequest',
          'pullRequest',
          'Pull request #12: all checks passed and nothing is open.',
        ])
        yield* quit
      }),
    120_000,
  )

  it.live(
    'has what mends it pushed also when a limit came in between',
    () =>
      Effect.gen(function* () {
        const { gitHub, launch } = yield* setup
        gitHub.set({ pullRequests: [rawPullRequest({})] })
        const { care, itemsOf, lastly, newThread, projectId, quit, threads, until } = yield* launch
        const lines = 'wc -l < fixes.txt'
        // Fails with other words each time.
        yield* care.SetCheckCommand({ projectId, command: `touch fixes.txt; ${lines}; false` })
        for (const by of ['limit', undefined] as const) {
          const id = yield* newThread
          yield* care.SetFixing({ threadId: id, on: true })
          yield* care.LookAfter({ threadId: id, pullRequest: 12 })
          yield* threads.sendTurn(id, `limit 3600 ${by ?? 'user'}.txt`, [], 'pullRequest')
          yield* until(threads.findThread(id), ({ state }) => state._tag === 'Failed')
          yield* threads.continueAfterLimit(id, by)
          yield* threads.sendQueued(id, by)
          yield* lastly(id, 'Stopped fixing')
          const fixes = (yield* itemsOf(id)).flatMap(({ content }) =>
            content._tag === 'UserMessage' && content.by === 'check' ? [content.text] : [],
          )
          assert.lengthOf(fixes, 3)
          for (const fix of fixes) assert.include(fix, 'push this branch')
          yield* care.LookAfter({ threadId: id, pullRequest: null })
        }
        yield* quit
      }),
    120_000,
  )

  it.live(
    'hears nothing by itself after a turn that was stopped or cut off, but the user hears once that there is news',
    () =>
      Effect.gen(function* () {
        const { gitHub, launch } = yield* setup
        gitHub.set({ pullRequests: [broken('a')], failedLog: 'expected 2' })
        const NEWS = 'Pull request #12 has news. The agent gets it once you go on.'
        const first = yield* launch
        const id = yield* first.newThread
        yield* first.threads.sendTurn(id, 'wait')
        yield* first.until(first.threads.findThread(id), ({ state }) => state._tag === 'Running')
        yield* first.care.LookAfter({ threadId: id, pullRequest: 12 })
        yield* first.threads.interrupt(id)
        assert.deepStrictEqual(yield* first.lastly(id, 'has news'), ['user', 'Stopped.', NEWS])
        yield* first.quit

        const looked = () => gitHub.calls().length
        const before = looked()
        const next = yield* launch
        yield* next.until(Effect.sync(looked), (calls) => calls > before)
        yield* Effect.promise(() => setTimeout(500))
        assert.deepStrictEqual(yield* next.story(id), ['user', 'Stopped.', NEWS])
        yield* next.threads.sendTurn(id, 'wait')
        yield* next.until(next.threads.findThread(id), ({ state }) => state._tag === 'Running')
        yield* next.quit

        const last = yield* launch
        const quit = 'The app was quit while the agent was working.'
        assert.deepStrictEqual(yield* last.lastly(id, 'has news'), ['user', 'Stopped.', NEWS, 'user', quit, NEWS])
        yield* last.threads.sendTurn(id, 'hello')
        yield* last.idle(id)
        // Rather than waiting for the next look.
        yield* last.care.LookAfter({ threadId: id, pullRequest: 12 })
        yield* last.lastly(id, 'pullRequest')
        yield* last.quit
      }),
    120_000,
  )

  it.live(
    'hears the news after such a turn with one click, also when an older build has told of it',
    () =>
      Effect.gen(function* () {
        const { folder, gitHub, launch } = yield* setup
        gitHub.set({ pullRequests: [broken('a')], failedLog: 'expected 2' })
        const NEWS = 'Pull request #12 has news. The agent gets it once you go on.'
        const first = yield* launch
        const id = yield* first.newThread
        yield* first.threads.sendTurn(id, 'wait')
        yield* first.until(first.threads.findThread(id), ({ state }) => state._tag === 'Running')
        yield* first.care.LookAfter({ threadId: id, pullRequest: 12 })
        yield* first.threads.interrupt(id)
        yield* first.lastly(id, 'has news')
        yield* first.quit
        const db = new DatabaseSync(join(folder, '..', 'data.db'))
        db.exec("UPDATE items SET json = json_remove(json, '$.content.newsOf')")
        db.close()

        const next = yield* launch
        assert.deepStrictEqual(yield* next.until(next.story(id), (all) => all.length > 3), [
          'user',
          'Stopped.',
          NEWS,
          NEWS,
        ])
        yield* next.care.SendNews({ threadId: id })
        assert.deepStrictEqual(yield* next.lastly(id, 'pullRequest'), ['user', 'Stopped.', NEWS, NEWS, 'pullRequest'])
        yield* next.idle(id)
        // There is none any more.
        yield* next.care.SendNews({ threadId: id })
        yield* Effect.promise(() => setTimeout(500))
        assert.deepStrictEqual(yield* next.story(id), ['user', 'Stopped.', NEWS, NEWS, 'pullRequest'])
        yield* next.quit
      }),
    120_000,
  )

  it.live(
    'hears the news with one click after a turn that failed too, and by itself from then on',
    () =>
      Effect.gen(function* () {
        const { gitHub, launch } = yield* setup
        gitHub.set({ pullRequests: [broken('a')], failedLog: 'expected 2' })
        const { care, idle, lastly, newThread, quit, threads, until } = yield* launch
        const id = yield* newThread
        yield* threads.sendTurn(id, 'crash')
        yield* until(threads.findThread(id), ({ state }) => state._tag === 'Failed')
        yield* care.LookAfter({ threadId: id, pullRequest: 12 })
        yield* lastly(id, 'has news')
        yield* care.SendNews({ threadId: id })
        yield* lastly(id, 'pullRequest')
        yield* idle(id)
        assert.isFalse(yield* threads.isHalted(id))
        yield* quit
      }),
    120_000,
  )

  it.live(
    'hears nothing either after a follow-up on such a turn, whose own work is checked but not fixed',
    () =>
      Effect.gen(function* () {
        const { gitHub, launch } = yield* setup
        gitHub.set({ pullRequests: [broken('a')], failedLog: 'expected 2' })
        const NEWS = 'Pull request #12 has news. The agent gets it once you go on.'
        const first = yield* launch
        yield* first.care.SetCheckCommand({ projectId: first.projectId, command: 'exit 1' })
        const [stopped, cutOff] = [yield* first.newThread, yield* first.newThread]
        for (const id of [stopped, cutOff]) {
          yield* first.care.SetFixing({ threadId: id, on: true })
          yield* first.threads.sendTurn(id, 'wait')
          yield* first.until(first.threads.findThread(id), ({ state }) => state._tag === 'Running')
        }
        yield* first.threads.interrupt(stopped)
        yield* first.idle(stopped)
        yield* first.quit

        const next = yield* launch
        const quit = 'The app was quit while the agent was working.'
        for (const [id, before] of [
          [stopped, ['user', 'Stopped.']],
          [cutOff, ['user', quit]],
        ] as const) {
          yield* next.threads.sendTurn(id, `write ${id}.txt`, [], 'later')
          yield* next.lastly(id, 'check failed')
          yield* next.care.LookAfter({ threadId: id, pullRequest: 12 })
          assert.deepStrictEqual(yield* next.lastly(id, 'has news'), [...before, 'user', 'check failed', NEWS])
          yield* next.care.LookAfter({ threadId: id, pullRequest: null })
        }
        yield* next.care.SetCheckCommand({ projectId: next.projectId, command: '' })
        yield* next.threads.sendTurn(stopped, 'hello')
        yield* next.idle(stopped)
        yield* next.care.LookAfter({ threadId: stopped, pullRequest: 12 })
        yield* next.lastly(stopped, 'pullRequest')
        yield* next.quit
      }),
    120_000,
  )

  it.live(
    'hears nothing by itself after a turn that failed, also after a restart',
    () =>
      Effect.gen(function* () {
        const { gitHub, launch } = yield* setup
        gitHub.set({ pullRequests: [broken('a')], failedLog: 'expected 2' })
        const first = yield* launch
        const id = yield* first.newThread
        yield* first.threads.sendTurn(id, 'crash')
        yield* first.until(first.threads.findThread(id), ({ state }) => state._tag === 'Failed')
        yield* first.quit

        const next = yield* launch
        yield* next.care.LookAfter({ threadId: id, pullRequest: 12 })
        const news = ['user', 'The fake agent crashed.', 'Pull request #12 has news. The agent gets it once you go on.']
        assert.deepStrictEqual(yield* next.until(next.story(id), (all) => all.length > 2), news)
        yield* next.threads.sendTurn(id, 'hello')
        yield* next.idle(id)
        yield* next.care.LookAfter({ threadId: id, pullRequest: 12 })
        assert.deepStrictEqual(yield* next.lastly(id, 'pullRequest'), [...news, 'user', 'pullRequest'])
        yield* next.quit
      }),
    120_000,
  )

  it.live(
    'hears nothing by itself after a turn that could not be saved, also after a restart, until the user writes',
    () =>
      Effect.gen(function* () {
        const { folder, gitHub, launch } = yield* setup
        gitHub.set({ pullRequests: [broken('a')], failedLog: 'expected 2' })
        const first = yield* launch
        const id = yield* first.newThread
        yield* first.threads.sendTurn(id, 'wait')
        yield* first.until(first.threads.findThread(id), ({ state }) => state._tag === 'Running')
        const db = new DatabaseSync(join(folder, '..', 'data.db'))
        db.exec(
          "CREATE TRIGGER broken BEFORE INSERT ON items BEGIN SELECT RAISE(FAIL, 'database or disk is full'); END",
        )
        yield* first.threads.interrupt(id)
        yield* first.until(first.threads.findThread(id), ({ state }) => state._tag === 'Failed')
        db.exec('DROP TRIGGER broken')
        db.close()
        assert.isTrue(yield* first.threads.isHalted(id))
        yield* first.quit

        const next = yield* launch
        yield* next.care.LookAfter({ threadId: id, pullRequest: 12 })
        yield* next.until(next.story(id), (all) => all.some((what) => /has news|^pullRequest$/.test(what)))
        assert.notInclude(yield* next.story(id), 'pullRequest')
        yield* next.threads.sendTurn(id, 'hello')
        yield* next.idle(id)
        yield* next.care.LookAfter({ threadId: id, pullRequest: 12 })
        yield* next.lastly(id, 'pullRequest')
        yield* next.quit
      }),
    120_000,
  )

  it.live(
    'hears nothing by itself after an update from a version that never noted what was stopped',
    () =>
      Effect.gen(function* () {
        const { folder, gitHub, launch } = yield* setup
        gitHub.set({ pullRequests: [rawPullRequest({})] })
        const file = join(folder, '..', 'data.db')
        const halted = () => {
          const db = new DatabaseSync(file)
          const value = db.prepare("SELECT value FROM settings WHERE key = 'halted'").get()?.value
          db.close()
          return value
        }
        const first = yield* launch
        const [on, off] = [yield* first.newThread, yield* first.newThread]
        yield* first.threads.sendTurn(on, 'wait')
        yield* first.until(first.threads.findThread(on), ({ state }) => state._tag === 'Running')
        yield* first.threads.interrupt(on)
        yield* first.idle(on)
        yield* first.care.LookAfter({ threadId: off, pullRequest: 12 })
        yield* first.care.LookAfter({ threadId: off, pullRequest: null })
        yield* first.care.LookAfter({ threadId: on, pullRequest: 12 })
        yield* first.quit
        asBefore(file, () => {})

        gitHub.set({ pullRequests: [broken('a')], failedLog: 'expected 2' })
        const next = yield* launch
        assert.strictEqual(halted(), JSON.stringify([on]))
        const news = ['user', 'Stopped.', 'Pull request #12 has news. The agent gets it once you go on.']
        assert.deepStrictEqual(yield* next.lastly(on, 'has news'), news)
        yield* next.threads.sendTurn(on, 'hello')
        yield* next.idle(on)
        yield* next.care.LookAfter({ threadId: on, pullRequest: 12 })
        yield* next.lastly(on, 'pullRequest')
        yield* next.quit

        // A build that kept it knows better.
        asBefore(file, (db) => db.exec("INSERT INTO settings VALUES ('halted', '[]')"))
        yield* (yield* launch).quit
        assert.strictEqual(halted(), '[]')
      }),
    120_000,
  )

  it.effect(
    'hears nothing in the seconds that a sleeping Mac wakes, but once it is there to stay',
    () =>
      Effect.gen(function* () {
        const mac = yield* sleepingMac
        const { gitHub, launch } = yield* setup
        gitHub.set({ pullRequests: [rawPullRequest({})] })
        const looked = Effect.sync(() => looksOf(gitHub))
        yield* Effect.gen(function* () {
          const { care, lastly, newThread, quit, story, until } = yield* launch
          const id = yield* newThread
          yield* care.LookAfter({ threadId: id, pullRequest: 12 })
          yield* until(looked, (looks) => looks > 0)
          // Until it waits for its next look.
          yield* Effect.promise(() => setTimeout(1_000))
          gitHub.set({ pullRequests: [broken('a')] })
          const before = yield* looked
          yield* TestClock.adjust('115 seconds')
          assert.strictEqual(yield* looked, before)
          yield* mac.sleep(3_600_000)
          yield* TestClock.adjust('5 seconds')
          yield* Effect.promise(() => setTimeout(1_000))
          assert.strictEqual(yield* looked, before)
          assert.deepStrictEqual(yield* story(id), [])
          yield* TestClock.adjust('70 seconds')
          yield* lastly(id, 'pullRequest')
          yield* quit
        }).pipe(Effect.provide(mac.layer))
      }),
    120_000,
  )

  it.effect(
    'keeps the Mac awake for its checks, but not for more than two hours',
    () =>
      Effect.gen(function* () {
        const { gitHub, launch } = yield* setup
        const running = (sha: string) =>
          rawPullRequest({ headRefOid: sha.repeat(40), commits: checksOf([checkRun('unit', null)]) })
        const { care, idle, newThread, quit, threads, until } = yield* launch
        const isUnderway = Effect.map(Stream.runHead(threads.isUnderway), Option.getOrThrow)
        const becomes = (wanted: boolean) => until(isUnderway, (is) => is === wanted)
        /** Goes on in small steps, as time that passes while it asks GitHub brings no next look. */
        const inTime = (is: Effect.Effect<boolean>) =>
          Effect.andThen(
            TestClock.adjust('30 seconds'),
            Effect.promise(() => setTimeout(50)),
          ).pipe(Effect.andThen(is), Effect.repeat({ until: (done) => done }))
        gitHub.set({ pullRequests: [running('a')] })
        const id = yield* newThread
        yield* care.LookAfter({ threadId: id, pullRequest: 12 })
        yield* becomes(true)
        yield* TestClock.adjust('118 minutes')
        assert.isTrue(yield* isUnderway)
        // Not on battery.
        assert.isFalse(Option.getOrThrow(yield* Stream.runHead(threads.isBusy)))
        yield* TestClock.adjust('3 minutes')
        yield* becomes(false)
        const before = gitHub.calls().length
        yield* inTime(Effect.sync(() => gitHub.calls().length > before + 3))
        assert.isFalse(yield* isUnderway)
        // Another commit, until its checks are done.
        gitHub.set({ pullRequests: [running('b')] })
        yield* inTime(isUnderway)
        gitHub.set({ pullRequests: [rawPullRequest({ headRefOid: 'b'.repeat(40), commits: PASSED })] })
        yield* inTime(Effect.map(isUnderway, (is) => !is))
        // The agent may have pushed, and its checks have yet to begin.
        yield* threads.sendTurn(id, 'hello')
        yield* idle(id)
        yield* becomes(true)
        yield* TestClock.adjust('6 minutes')
        yield* becomes(false)
        // The same commit once more: somebody ran them again.
        gitHub.set({ pullRequests: [running('b')] })
        yield* inTime(isUnderway)
        yield* care.LookAfter({ threadId: id, pullRequest: null })
        yield* becomes(false)
        yield* care.LookAfter({ threadId: id, pullRequest: 12 })
        yield* inTime(isUnderway)
        // Nobody looks at the checks of a chat that is archived.
        const archivedAt = yield* Clock.currentTimeMillis
        yield* threads.archive(id, true)
        yield* inTime(Effect.map(isUnderway, (is) => !is))
        assert.isBelow((yield* Clock.currentTimeMillis) - archivedAt, 3_600_000)
        yield* threads.archive(id, false)
        yield* inTime(isUnderway)
        // Nor while it waits for a yes, and then again once it is done.
        yield* threads.sendTurn(id, 'approve')
        const { state } = yield* until(threads.findThread(id), ({ state }) => state._tag === 'AwaitingApproval')
        const askedAt = yield* Clock.currentTimeMillis
        yield* inTime(Effect.map(isUnderway, (is) => !is))
        assert.isBelow((yield* Clock.currentTimeMillis) - askedAt, 3_600_000)
        if (state._tag === 'AwaitingApproval') yield* threads.respond(id, state.approvalId, 'accept')
        yield* idle(id)
        yield* TestClock.adjust('6 minutes')
        yield* inTime(isUnderway)
        // Nor after a Stop, until the user goes on.
        yield* threads.sendTurn(id, 'wait')
        yield* until(threads.findThread(id), ({ state }) => state._tag === 'Running')
        yield* threads.interrupt(id)
        yield* idle(id)
        const haltedAt = yield* Clock.currentTimeMillis
        yield* inTime(Effect.map(isUnderway, (is) => !is))
        assert.isBelow((yield* Clock.currentTimeMillis) - haltedAt, 3_600_000)
        yield* threads.sendTurn(id, 'hello')
        yield* idle(id)
        yield* TestClock.adjust('6 minutes')
        yield* inTime(isUnderway)
        // Nor while its queue waits for the user.
        yield* threads.sendTurn(id, 'wait')
        yield* until(threads.findThread(id), ({ state }) => state._tag === 'Running')
        yield* threads.queueMessage(id, { text: 'later', images: [] }, 'afterTurn')
        yield* threads.interrupt(id)
        const stoppedAt = yield* Clock.currentTimeMillis
        yield* inTime(Effect.map(isUnderway, (is) => !is))
        assert.isBelow((yield* Clock.currentTimeMillis) - stoppedAt, 3_600_000)
        yield* quit
      }),
    120_000,
  )

  it.effect(
    'says once what only the user can mend on the way to GitHub, and goes on looking',
    () =>
      Effect.gen(function* () {
        const { gitHub, launch } = yield* setup
        const signedOut = { code: 1, stderr: 'gh: Bad credentials (HTTP 401)' }
        const NOTICE =
          'Pull request #12 can’t be looked after for now. Not signed in to GitHub. Run gh auth login in the terminal.'
        const looks = Effect.sync(() => gitHub.calls().length)
        /** Until two more looks are dealt with, as a later one began. The clock goes on with each try: one may take long. */
        const again = Effect.fnUntraced(function* (until: (typeof first)['until']) {
          const before = yield* looks
          yield* until(Effect.andThen(TestClock.adjust('20 seconds'), looks), (calls) => calls > before + 2)
        })
        gitHub.set({ fail: { code: 1, stderr: 'error connecting to api.github.com' } })
        const first = yield* launch
        const id = yield* first.newThread
        yield* first.care.LookAfter({ threadId: id, pullRequest: 12 })
        yield* again(first.until)
        assert.deepStrictEqual(yield* first.story(id), [])
        gitHub.set({ fail: signedOut })
        for (let i = 0; i < 2; i++) yield* again(first.until)
        assert.deepStrictEqual(yield* first.story(id), [NOTICE])
        assert.isNumber((yield* first.threads.findThread(id)).unread)
        yield* first.quit

        const next = yield* launch
        for (let i = 0; i < 2; i++) yield* again(next.until)
        assert.deepStrictEqual(yield* next.story(id), [NOTICE])
        assert.strictEqual((yield* next.state).threads[id]?.pullRequest, 12)
        gitHub.set({ fail: null, pullRequests: [rawPullRequest({})] })
        yield* again(next.until)
        gitHub.set({ fail: signedOut })
        for (let i = 0; i < 2; i++) yield* again(next.until)
        assert.deepStrictEqual(yield* next.story(id), [NOTICE, NOTICE])
        gitHub.set({ fail: null, pullRequests: [broken('a')] })
        // Notes may follow the message: with this clock, saving the files for it seems to take too long.
        const story = Effect.andThen(TestClock.adjust('20 seconds'), next.story(id))
        yield* next.until(story, (all) => all.includes('pullRequest'))
        yield* next.quit
      }),
    120_000,
  )

  it.effect(
    'goes on looking after a full disk, and stops when it is switched off meanwhile',
    () =>
      Effect.gen(function* () {
        const { folder, gitHub, launch } = yield* setup
        gitHub.set({ pullRequests: [rawPullRequest({})] })
        const { care, newThread, quit, story, until } = yield* launch
        const looks = Effect.sync(() => looksOf(gitHub))
        const later = Effect.andThen(TestClock.adjust('20 seconds'), looks)
        const id = yield* newThread
        yield* care.LookAfter({ threadId: id, pullRequest: 12 })
        yield* until(looks, (all) => all > 0)
        const db = new DatabaseSync(join(folder, '..', 'data.db'))
        const fill = () =>
          db.exec(
            "CREATE TRIGGER broken BEFORE INSERT ON care BEGIN SELECT RAISE(FAIL, 'database or disk is full'); END",
          )
        fill()
        gitHub.set({ pullRequests: [broken('a')], failedLog: 'expected 2' })
        // The log is read right before what fails.
        const failures = Effect.sync(() => gitHub.calls().filter(({ args }) => args.includes('--log-failed')).length)
        const before = yield* failures
        yield* until(Effect.andThen(later, failures), (all) => all > before + 1)
        assert.deepStrictEqual(yield* story(id), [])
        db.exec('DROP TRIGGER broken')
        yield* until(Effect.andThen(later, story(id)), (all) => all.length > 0)
        assert.deepStrictEqual(yield* story(id), ['pullRequest'])

        gitHub.set({ pullRequests: [broken('b')] })
        fill()
        const again = yield* failures
        yield* until(Effect.andThen(later, failures), (all) => all > again)
        // Until it waits.
        yield* Effect.promise(() => setTimeout(1_000))
        db.exec('DROP TRIGGER broken')
        db.close()
        yield* care.LookAfter({ threadId: id, pullRequest: null })
        const asked = yield* looks
        for (let i = 0; i < 20; i++) yield* later
        yield* Effect.promise(() => setTimeout(500))
        assert.strictEqual(yield* looks, asked)
        assert.deepStrictEqual(yield* story(id), ['pullRequest'])
        yield* quit
      }),
    120_000,
  )

  it.effect(
    'waits while it is busy or has messages that wait, and tells when all is well, and what GitHub lacks',
    () =>
      Effect.gen(function* () {
        const { folder, git, gitHub, launch } = yield* setup
        git('update-ref', 'refs/remotes/origin/basket', 'HEAD')
        gitHub.set({ pullRequests: [rawPullRequest({ commits: PASSED })] })
        const { care, idle, lastly, newThread, quit, story, threads, until } = yield* launch
        const id = yield* newThread
        yield* threads.sendTurn(id, 'wait')
        yield* threads.queueMessage(id, { text: 'later', images: [] }, 'afterTurn')
        yield* care.LookAfter({ threadId: id, pullRequest: 12 })
        yield* threads.interrupt(id)
        yield* idle(id)
        // Another chat, which is free, shows that there was time to look.
        yield* care.LookAfter({ threadId: yield* newThread, pullRequest: 13 })
        const looksAt = (number: number) => gitHub.calls().filter(({ input }) => input.includes(`"number":${number}`))
        for (const times of [1, 2]) {
          yield* until(
            Effect.sync(() => looksAt(13).length),
            (looks) => looks >= times,
          )
          yield* TestClock.adjust('5 minutes')
        }
        assert.deepStrictEqual(looksAt(12), [])
        const [queued] = (yield* threads.findThread(id)).queue
        assert(queued)
        yield* threads.unqueueMessage(id, queued.id)
        yield* TestClock.adjust('2 seconds')
        assert.deepStrictEqual(yield* lastly(id, 'all checks passed'), [
          'user',
          'Stopped.',
          'Pull request #12: all checks passed and nothing is open.',
        ])
        assert.isNumber((yield* threads.findThread(id)).unread)
        git('-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '--allow-empty', '-m', 'y')
        writeFileSync(join(folder, 'left.txt'), 'x')
        gitHub.set({ pullRequests: [rawPullRequest({ commits: PASSED, reviewDecision: 'APPROVED' })] })
        yield* TestClock.adjust('2 minutes')
        yield* lastly(
          id,
          'Pull request #12: approved, and can be merged. Not in it: 1 unpushed commit, 1 uncommitted file.',
        )
        yield* care.LookAfter({ threadId: id, pullRequest: null })
        assert.strictEqual((yield* story(id)).length, 4)
        yield* quit
      }),
    120_000,
  )

  it.live(
    'is asked to push what mends its check too, for as long as it looks after it',
    () =>
      Effect.gen(function* () {
        const { gitHub, launch } = yield* setup
        gitHub.set({ pullRequests: [rawPullRequest({})] })
        const { care, itemsOf, lastly, newThread, projectId, quit, threads } = yield* launch
        const lines = 'wc -l < fixes.txt'
        yield* care.SetCheckCommand({
          projectId,
          command: `touch fixes.txt; ${lines}; test $(${lines}) -ge 2 && rm fixes.txt`,
        })
        const asked = Effect.fnUntraced(function* (isLookedAfter: boolean) {
          const id = yield* newThread
          yield* care.SetFixing({ threadId: id, on: true })
          yield* care.LookAfter({ threadId: id, pullRequest: 12 })
          if (!isLookedAfter) yield* care.LookAfter({ threadId: id, pullRequest: null })
          yield* threads.sendTurn(id, `write ${id}.txt`, [], 'pullRequest')
          yield* lastly(id, 'check completed')
          return (yield* itemsOf(id)).flatMap(({ content }) =>
            content._tag === 'UserMessage' && content.by === 'check' ? [content.text.includes('push this branch')] : [],
          )
        })
        assert.deepStrictEqual(yield* asked(false), [false, false])
        assert.deepStrictEqual(yield* asked(true), [true, true])
        yield* quit
      }),
    120_000,
  )
})
