import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { assert, describe, it } from '@effect/vitest'
import { Clock, Effect, type Scope } from 'effect'
import { TestClock } from 'effect/testing'
import { profilesIn } from '../src/backend/awsSignIn.ts'
import { AccountId, type Item, ItemId, type ThreadId, UNSET } from '../src/shared/domain.ts'
import { firstToSend, waitingIn } from '../src/shared/limits.ts'
import { isTakenUp } from '../src/shared/schedule.ts'
import { setup, waitFor } from './careSetup.ts'
import { checkRun, checksOf, rawPullRequest } from './fakeGh.ts'

const EXPIRED = 'Error when retrieving token from sso: Token has expired and refresh failed'
const ran = (command: string, output = EXPIRED): Item => ({
  id: ItemId.make(command),
  status: 'failed',
  content: { _tag: 'Command', command, output },
})

describe('the profile whose sign-in a command missed', () => {
  it.each([
    ['aws s3 ls --profile prod', ['prod']],
    ['aws --profile=lp-prod s3 ls | tail -1', ['lp-prod']],
    ["/bin/zsh -lc 'aws s3 ls --profile prod'", ['prod']],
    ['AWS_PROFILE=prod terraform plan', ['prod']],
    ['export AWS_PROFILE="prod"; make backups', ['prod']],
    ['aws s3 ls --profile test; aws s3 ls --profile prod; aws s3 ls --profile test', ['test', 'prod']],
    ['aws s3 ls', []],
    ['aws s3 ls --profile "$p"', []],
    ['aws s3 ls --profile $p', []],
    ['aws s3 ls --profile prod$n', []],
    ['aws s3 ls --profile prod-$(date)', []],
    ['aws s3 ls --profile --region', []],
    [`AWS_PROFILE=\${P:-prod} make`, []],
    ['MY_AWS_PROFILE=prod make', []],
  ] as const)('is read from %s', (command, profiles) => {
    assert.deepStrictEqual(profilesIn([ran(command)]), profiles)
  })

  it('counts only after an error that a new sign-in ends', () => {
    const line = 'aws s3 ls --profile prod'
    for (const output of [
      EXPIRED,
      'Error loading SSO Token: Token for main does not exist',
      'The SSO session associated with this profile has expired or is otherwise invalid.',
    ])
      assert.deepStrictEqual(profilesIn([ran(line, output)]), ['prod'], output)
    for (const output of ['', 'An error occurred (AccessDenied)', 'The config profile (prod) could not be found'])
      assert.deepStrictEqual(profilesIn([ran(line, output)]), [], output)
  })
})

/** The app with a program `aws` of the test's, which is signed in once `signedIn` is there. */
const play = Effect.gen(function* () {
  yield* TestClock.setTime(Date.now())
  const { gitHub, folder, launch } = yield* setup
  const bin = gitHub.path.split(':')[0] ?? assert.fail()
  const [log, signedIn] = [join(folder, '..', 'asked'), join(folder, '..', 'signed-in')]
  writeFileSync(
    join(bin, 'aws'),
    `#!/bin/sh\necho "$*" >> '${log}'\n[ -e '${signedIn}' ] && echo '{}' && exit 0\necho '${EXPIRED}' >&2\nexit 255\n`,
    { mode: 0o755 },
  )
  const asked = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [])
  let app = yield* launch
  yield* Effect.addFinalizer(() => app.quit)
  const start = Effect.fnUntraced(function* (text: string, isAlone = true) {
    const id = yield* app.newThread
    yield* app.threads.configureThread(id, AccountId.make('claude'), UNSET)
    yield* app.threads.setPermission(id, 'edit')
    yield* isAlone
      ? app.threads.sendTurn(id, text, [], 'later', undefined, undefined, { worksApart: false })
      : app.threads.sendTurn(id, text)
    yield* app.settled
    return id
  })
  return {
    ...{ start, asked, folder, gitHub, app: () => app },
    signIn: () => appendFileSync(signedIn, ''),
    queueOf: (id: ThreadId) => Effect.map(app.threads.findThread(id), ({ queue }) => queue),
    /** Until `aws` was asked once more, and what came of it is over. */
    nextLook: Effect.gen(function* () {
      const before = asked().length
      yield* TestClock.adjust('1 minute')
      while (asked().length === before) yield* Effect.promise(() => setTimeout(20))
      yield* app.settled
    }),
    restart: Effect.gen(function* () {
      yield* app.quit
      app = yield* launch
      yield* app.settled
    }),
  }
})
const LOOK = 'aws s3 ls --profile prod'
const run = <A, E>(name: string, test: Effect.Effect<A, E, Scope.Scope>) =>
  it.effect(name, () => Effect.scoped(test), 120_000)

describe('a chat that nobody is in, and that missed an AWS sign-in', () => {
  run(
    'goes on once when that works again, also after a restart, with nobody there',
    Effect.gen(function* () {
      const { app, asked, nextLook, queueOf, restart, signIn, start } = yield* play
      const id = yield* start(LOOK)
      const [waiting, ...others] = yield* queueOf(id)
      assert.deepStrictEqual([waiting?.by, waiting?.signIn, others], ['signIn', 'prod', []])
      yield* nextLook
      yield* restart
      assert.lengthOf(yield* queueOf(id), 1)
      assert.deepStrictEqual(yield* app().story(id), ['user'])

      signIn()
      yield* nextLook
      assert.deepStrictEqual(yield* app().story(id), ['user', 'signIn'])
      assert.lengthOf(yield* queueOf(id), 0)
      assert.isTrue(yield* app().threads.isAlone(id))
      const looks = asked().length
      yield* TestClock.adjust('5 minutes')
      yield* app().settled
      assert.lengthOf(asked(), looks)
      for (const line of asked()) assert.strictEqual(line, 'sts get-caller-identity --profile prod')
    }),
  )

  run(
    'waits no longer once the user says something, starts a command there or deletes the line',
    Effect.gen(function* () {
      const { app, asked, queueOf, signIn, start } = yield* play
      const [told, back, deleted] = [yield* start(LOOK), yield* start(LOOK), yield* start(LOOK)]
      yield* app().threads.sendTurn(told, 'Never mind')
      yield* app().threads.noteBack(back)
      const [line] = yield* queueOf(deleted)
      yield* app().threads.unqueueMessage(deleted, line?.id ?? assert.fail())
      yield* app().settled
      signIn()
      const looks = asked().length
      yield* TestClock.adjust('5 minutes')
      yield* app().settled
      assert.lengthOf(asked(), looks)
      assert.deepStrictEqual(yield* app().story(told), ['user', 'user'])
      for (const id of [back, deleted]) {
        assert.lengthOf(yield* queueOf(id), 0)
        assert.deepStrictEqual(yield* app().story(id), ['user'])
      }
    }),
  )

  run(
    'waits until the user deletes the line, also when its agent wakes by itself',
    Effect.gen(function* () {
      const { app, queueOf, start } = yield* play
      const [kept, deleted] = [yield* start(`${LOOK} &`), yield* start(`${LOOK} &`)]
      const [line] = yield* queueOf(deleted)
      yield* app().threads.unqueueMessage(deleted, line?.id ?? assert.fail())
      for (const id of [kept, deleted]) yield* app().threads.stopTask(id, 'build')
      yield* app().settled
      for (const id of [kept, deleted])
        assert.isTrue(
          (yield* app().itemsOf(id)).some(({ content }) => 'text' in content && content.text === 'Woke up.'),
        )
      assert.lengthOf(yield* queueOf(kept), 1)
      assert.lengthOf(yield* queueOf(deleted), 0)
    }),
  )

  run(
    'holds up no schedule once it was in the archive, as only a click sends it then',
    Effect.gen(function* () {
      const { app, queueOf, start } = yield* play
      const id = yield* start(LOOK)
      yield* app().threads.archive(id, true)
      yield* app().threads.archive(id, false)
      assert.isTrue((yield* queueOf(id))[0]?.missed)
      assert.isFalse(isTakenUp(yield* app().threads.findThread(id), yield* Clock.currentTimeMillis))
    }),
  )

  run(
    'waits neither in the archive nor longer than 12 hours, and then holds up no schedule',
    Effect.gen(function* () {
      const { app, asked, queueOf, start } = yield* play
      const id = yield* start(LOOK)
      const isWaiting = Effect.gen(function* () {
        return isTakenUp(yield* app().threads.findThread(id), yield* Clock.currentTimeMillis)
      })
      const away = yield* start('aws s3 ls --profile away')
      yield* app().threads.archive(away, true)
      assert.isTrue(yield* isWaiting)
      yield* TestClock.adjust('13 hours')
      yield* app().settled
      const looks = asked().length
      yield* TestClock.adjust('5 minutes')
      yield* app().settled
      assert.lengthOf(asked(), looks)
      assert.isFalse(yield* isWaiting)
      assert.lengthOf(yield* queueOf(id), 1)
      assert.lengthOf(
        asked().filter((line) => line.endsWith('away')),
        1,
      )
    }),
  )

  run(
    'waits for nothing in a chat of the user’s, when the sign-in works, or without a plain profile',
    Effect.gen(function* () {
      const { asked, queueOf, signIn, start } = yield* play
      const theirs = yield* start(LOOK, false)
      const unnamed = yield* start('aws s3 ls --profile "$p"')
      assert.lengthOf(asked(), 0)
      signIn()
      const works = yield* start(LOOK)
      assert.lengthOf(asked(), 1)
      for (const id of [theirs, unnamed, works]) assert.lengthOf(yield* queueOf(id), 0)
    }),
  )

  run(
    'is still a chat that nobody is in then, so what the user stopped before goes on waiting for them',
    Effect.gen(function* () {
      const { app, nextLook, queueOf, signIn, start } = yield* play
      const { threads, until } = app()
      const id = yield* start('hello', false)
      yield* threads.sendTurn(id, 'wait')
      yield* until(threads.findThread(id), ({ state }) => state._tag === 'Running')
      yield* threads.queueMessage(id, { text: 'push it', images: [] }, 'afterTurn')
      yield* threads.interrupt(id)
      yield* app().settled
      yield* threads.sendTurn(id, LOOK, [], 'later', undefined, undefined, { worksApart: false })
      yield* app().settled
      assert.deepStrictEqual(
        (yield* queueOf(id)).map(({ by, text }) => by ?? text),
        ['signIn', 'push it'],
      )
      // The user's own message is what waits for them.
      assert.deepStrictEqual(
        waitingIn(yield* threads.findThread(id)).map(({ text }) => text),
        ['push it'],
      )
      signIn()
      yield* nextLook
      assert.strictEqual((yield* app().story(id)).at(-1), 'signIn')
      assert.deepStrictEqual(
        (yield* queueOf(id)).map(({ text }) => text),
        ['push it'],
      )
      assert.isTrue(yield* threads.isAlone(id))
      assert.isTrue(yield* threads.isHalted(id))
    }),
  )

  run(
    'is not what Send sends while a message of the user’s waits too',
    Effect.gen(function* () {
      const { app, queueOf, start } = yield* play
      const { itemsOf, threads, until } = app()
      const id = yield* start(LOOK)
      yield* threads.sendTurn(id, 'wait', [], 'later', undefined, undefined, { worksApart: false })
      yield* until(threads.findThread(id), ({ state }) => state._tag === 'Running')
      yield* threads.queueMessage(id, { text: 'push it', images: [] }, 'afterTurn')
      yield* threads.interrupt(id)
      yield* app().settled
      const queue = yield* queueOf(id)
      assert.deepStrictEqual(
        queue.map(({ by, text }) => by ?? text),
        ['signIn', 'push it'],
      )
      assert.strictEqual(firstToSend(queue)?.text, 'push it')
      yield* threads.sendQueued(id)
      yield* app().settled
      const sent = (yield* itemsOf(id)).flatMap(({ content }) => (content._tag === 'UserMessage' ? [content.text] : []))
      assert.deepStrictEqual(sent, [LOOK, 'wait', 'push it'])
      // The user is back, so nothing goes on without them.
      assert.lengthOf(yield* queueOf(id), 0)
    }),
  )

  run(
    'is what Send sends when nothing else waits',
    Effect.gen(function* () {
      const { app, queueOf, start } = yield* play
      const id = yield* start(LOOK)
      const [line] = yield* queueOf(id)
      yield* app().threads.sendQueued(id)
      yield* app().settled
      const last = (yield* app().itemsOf(id)).findLast(({ content }) => content._tag === 'UserMessage')
      assert.deepInclude(last?.content, { text: line?.text ?? assert.fail() })
    }),
  )

  run(
    'waits on when a command that the user started before ends',
    Effect.gen(function* () {
      const { app, nextLook, queueOf, signIn, start } = yield* play
      const { story, threads } = app()
      const id = yield* start(LOOK)
      yield* threads.tellRan(id, { text: 'It ran.', images: [], ran: { command: 'make', code: 0 } }, 0)
      yield* app().settled
      assert.deepStrictEqual(yield* story(id), ['user', 'user'])
      assert.lengthOf(yield* queueOf(id), 1)
      signIn()
      yield* nextLook
      assert.strictEqual((yield* story(id)).at(-1), 'signIn')
    }),
  )

  run(
    'is kept going meanwhile, and waits on',
    Effect.gen(function* () {
      const { app, nextLook, queueOf, signIn, start } = yield* play
      const { care, story, threads } = app()
      const id = yield* start(`todo ${LOOK}, hello`)
      yield* care.KeepGoing({ threadId: id, going: { until: null } })
      yield* app().settled
      assert.deepStrictEqual((yield* story(id)).slice(0, 3), ['user', 'keepGoing', 'keepGoing'])
      assert.lengthOf(yield* queueOf(id), 1)
      assert.isTrue(yield* threads.isAlone(id))
      signIn()
      yield* nextLook
      assert.strictEqual((yield* story(id)).at(-1), 'signIn')
    }),
  )

  run(
    'holds back nothing of a pull request that the app looks after, and waits on',
    Effect.gen(function* () {
      const { app, gitHub, queueOf, start } = yield* play
      const { care, idle, story, threads, until } = app()
      const id = yield* start(LOOK)
      gitHub.set({
        pullRequests: [rawPullRequest({ commits: checksOf([checkRun('unit', 'FAILURE')]) })],
        failedLog: 'expected 2',
      })
      yield* care.LookAfter({ threadId: id, pullRequest: 12 })
      yield* until(story(id), (all) => all.includes('pullRequest'))
      yield* idle(id)
      assert.deepStrictEqual(yield* story(id), ['user', 'pullRequest'])
      assert.lengthOf(yield* queueOf(id), 1)
      assert.isTrue(yield* threads.isAlone(id))
    }),
  )

  run(
    'goes on after a plan limit first, and after the sign-in then',
    Effect.gen(function* () {
      const { app, nextLook, queueOf, signIn, start } = yield* play
      const { story, threads } = app()
      const id = yield* start(LOOK)
      yield* threads.sendTurn(id, 'limit 60', [], 'later', undefined, undefined, { worksApart: false })
      yield* app().settled
      yield* threads.continueAfterLimit(id, 'limit')
      assert.deepStrictEqual(
        (yield* queueOf(id)).map(({ by }) => by),
        ['limit', 'signIn'],
      )
      signIn()
      yield* TestClock.adjust('3 minutes')
      yield* app().settled
      assert.include(yield* story(id), 'limit')
      if ((yield* queueOf(id)).length > 0) yield* nextLook
      assert.deepStrictEqual((yield* story(id)).slice(-2), ['limit', 'signIn'])
      assert.lengthOf(yield* queueOf(id), 0)
    }),
  )

  run(
    'waits for the end of a plan limit that nothing else waits for',
    Effect.gen(function* () {
      const { app, asked, nextLook, queueOf, signIn, start } = yield* play
      const id = yield* start(LOOK)
      const resetsAt = new Date((yield* Clock.currentTimeMillis) + 10 * 60_000).toISOString()
      yield* app().threads.sendTurn(id, `limit ${resetsAt}`, [], 'later', undefined, undefined, { worksApart: false })
      yield* app().settled
      signIn()
      const looks = asked().length
      yield* TestClock.adjust('10 minutes')
      yield* app().settled
      assert.lengthOf(asked(), looks)
      assert.deepStrictEqual(
        (yield* queueOf(id)).map(({ by }) => by),
        ['signIn'],
      )
      yield* nextLook
      assert.strictEqual((yield* app().story(id)).at(-1), 'signIn')
      assert.lengthOf(yield* queueOf(id), 0)
    }),
  )

  run(
    'goes on during a check without keeping back what the user queued for after it',
    Effect.gen(function* () {
      const { app, folder, queueOf, signIn, start } = yield* play
      const { care, lastly, projectId, settled, story, threads, until } = app()
      const id = yield* start(LOOK)
      const go = join(folder, '..', 'go')
      yield* care.SetCheckCommand({ projectId, command: waitFor(go) })
      yield* care.SetFixing({ threadId: id, on: true })
      yield* threads.sendTurn(id, 'write a.txt', [], 'later', undefined, undefined, { worksApart: false })
      yield* lastly(id, 'check running')
      yield* threads.queueMessage(id, { text: 'open the PR', images: [] }, 'afterTurn')
      signIn()
      yield* TestClock.adjust('1 minute')
      yield* until(story(id), (all) => all.includes('signIn'))
      writeFileSync(go, '')
      yield* settled
      assert.lengthOf(yield* queueOf(id), 0)
      assert.strictEqual((yield* story(id)).at(-1), 'user')
    }),
  )
})
