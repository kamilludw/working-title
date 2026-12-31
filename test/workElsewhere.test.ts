import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { Drivers, type ProviderDriver } from '../src/backend/Driver.ts'
import { Exec } from '../src/backend/Exec.ts'
import { layer as fakeDriver } from '../src/backend/fakeDriver.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { findWork, mostlyIn, stepsIn } from '../src/backend/workElsewhere.ts'
import { AccountId, type Item, type ItemContent, ItemId, type ThreadId } from '../src/shared/domain.ts'
import { NeverRuleId } from '../src/shared/rpc/neverRun.ts'
import { seenRuns } from '../src/shared/seenRuns.ts'
import { pretending } from './agents.ts'
import { setupWith } from './careSetup.ts'
import { checkRun, checksOf, rawPullRequest } from './fakeGh.ts'

let count = 0
const item = (content: ItemContent, at = 1_000): Item => ({
  id: ItemId.make(`step-${count++}`),
  status: 'completed',
  content,
  at,
})
const command = (line: string, cwd?: string) =>
  item({ _tag: 'Command', command: line, output: '', ...(cwd !== undefined && { cwd }) })
const change = (path: string) => item({ _tag: 'FileChange', changes: [{ path, kind: 'add', diff: '' }] })

describe('the work of a chat', () => {
  it('is where its steps say, from where the shell is', () => {
    const folders = [
      change('/r/shop/src/a.ts'),
      command('cd ../shop && make'),
      command('git -C /r/shop log'),
      command('echo x; cd "../my shop"'),
      command('make', '/r/shop'),
      command('cd src', '/r/shop'),
      command('cd ~/notes'),
      // These name none.
      command('make'),
      command('echo cd /r/shop'),
      command('cd $HERE'),
    ].map((step) => stepsIn([step], '/r/app')[0]?.folders[0])
    assert.deepStrictEqual(folders, [
      ...['/r/shop/src', '/r/shop', '/r/shop', '/r/my shop', '/r/shop', '/r/shop/src', join(homedir(), 'notes')],
      ...[undefined, undefined, undefined],
    ])
  })

  it('went on elsewhere when 8 of the last 10 steps did, and none at home', () => {
    const steps = (...repos: ReadonlyArray<string>) => repos.map((repo, at) => ({ at: 100 - at, repos: [repo] }))
    const [eight, seven] = [8, 7].map((many) => Array.from({ length: many }, () => '/shop'))
    if (!eight || !seven) return assert.fail()
    assert.deepStrictEqual(mostlyIn(steps(...eight, '/docs', '/docs'), '/app'), { repo: '/shop', since: 93 })
    assert.isNull(mostlyIn(steps(...seven, '/docs', '/docs', '/docs'), '/app'))
    assert.isNull(mostlyIn(steps(...eight, '/shop', '/app'), '/app'))
    // Longer ago.
    assert.isNotNull(mostlyIn(steps(...eight, '/shop', '/shop', '/app'), '/app'))
    assert.isNotNull(mostlyIn(steps(...eight.slice(0, 5)), '/app'))
    assert.isNull(mostlyIn(steps(...eight.slice(0, 4)), '/app'))
  })

  const layer = Exec.layer.pipe(Layer.provide(Layer.succeed(LoginEnv, Effect.succeed(process.env as Env))))
  it.live('counts only once something was written there, and not in a submodule or for a while', () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'work-')))),
        (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
      )
      const repo = (name: string) => {
        mkdirSync(join(dir, name), { recursive: true })
        execFileSync('git', ['init', '-q'], { cwd: join(dir, name) })
        return join(dir, name)
      }
      const [app, shop, part] = [repo('app'), repo('shop'), repo('app/vendor/part')]
      const now = Date.now()
      const reads = (folder: string) =>
        [1, 2, 3, 4, 5].map((n) =>
          item({ _tag: 'Command', command: `cd ${folder} && cat ${n}`, output: '' }, now - 1_000),
        )
      assert.isNull(yield* findWork(reads(shop), null, app))
      writeFileSync(join(shop, 'new.ts'), '')
      writeFileSync(join(part, 'new.ts'), '')
      assert.deepStrictEqual(yield* findWork(reads(shop), null, app), { folder: shop, repo: shop })
      assert.isNull(yield* findWork(reads(part), null, app))
      // This one is in a temporary folder, unlike a chat of the user's.
      assert.isNull(yield* findWork(reads(shop), null, homedir()))
      const steps = reads(shop)
      assert.isNull(yield* findWork(steps, steps[0]?.id ?? null, app))
    }).pipe(Effect.provide(layer), Effect.scoped),
  )
})

describe('a chat whose work went on in another repo', () => {
  const start = Effect.fnUntraced(function* () {
    /** Where each agent was told that its chat is. */
    const places: Array<Effect.Effect<string> | undefined> = []
    const { folder, git, gitHub, launch } = yield* setupWith((dir) =>
      pretending(
        dir,
        Layer.effect(
          Drivers,
          Effect.gen(function* () {
            const spied = (driver: ProviderDriver): ProviderDriver => ({
              ...driver,
              start: (config) => {
                places.push(config.where)
                return driver.start(config)
              },
            })
            const { claude, codex, local } = yield* Drivers
            return { claude: spied(claude), codex: spied(codex), local: spied(local) }
          }),
        ).pipe(Layer.provide(fakeDriver)),
      ),
    )
    const till = join(folder, '../till')
    mkdirSync(till)
    execFileSync('git', ['init', '-qb', 'main'], { cwd: till })
    const commit = [
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.com',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'first',
    ]
    execFileSync('git', commit, { cwd: till })
    const app = yield* launch
    return { app, folder, git, gitHub, launch, places, till }
  })
  type App = Effect.Success<ReturnType<typeof start>>['app']
  const thread = (app: App, id: ThreadId) => app.threads.findThread(id)
  const isAt = (app: App, id: ThreadId, tag: 'Asks' | 'Moved') =>
    app.until(thread(app, id), ({ moveLine, state }) => state._tag === 'Idle' && moveLine?._tag === tag)

  it.live('goes there by itself with full access, before what is queued, and back', () =>
    Effect.gen(function* () {
      const { app, folder, till } = yield* start()
      const { care, idle, itemsOf, newThread, projectId, story, threads } = app
      const { id: other } = yield* threads.addProject(till)
      const id = yield* newThread
      yield* threads.setPermission(id, 'full')
      yield* care.SetCheckCommand({ projectId: other, command: 'test -e first && test ! -e shop' })
      yield* care.SetFixing({ threadId: id, on: true })
      yield* threads.sendTurn(id, `elsewhere ${till} first`)
      yield* threads.queueMessage(id, { text: 'write second', images: [] }, 'afterTurn')
      yield* app.until(thread(app, id), ({ queue, state }) => queue.length === 0 && state._tag === 'Idle')
      yield* app.settled

      const moved = yield* thread(app, id)
      assert.deepStrictEqual([moved.projectId, moved.worktree], [other, null])
      assert.deepStrictEqual(moved.moveLine, { _tag: 'Moved', from: { projectId, worktree: null }, waits: false })
      assert.isTrue(existsSync(join(till, 'second')))
      assert.isFalse(existsSync(join(folder, 'second')))
      assert.include(yield* story(id), 'check completed')
      // The user had that on for the check of the other project.
      assert.isUndefined((yield* app.state).threads[id]?.fixing || undefined)

      const second = (yield* itemsOf(id)).findLast(({ content }) => content._tag === 'UserMessage')
      if (!second) return assert.fail()
      yield* threads.tellRan(id, { text: 'It ran.', images: [], ran: { command: 'make', code: 0 } }, 0)
      yield* idle(id)
      assert.strictEqual((yield* thread(app, id)).moveLine?._tag, 'Moved')
      const { changes } = yield* threads.previewRestore(id, second.id)
      assert.deepStrictEqual(
        changes.map(({ path }) => path),
        ['second'],
      )

      yield* threads.answerMove(id, 'back')
      const back = yield* thread(app, id)
      assert.deepStrictEqual([back.projectId, back.moveLine], [projectId, null])
      yield* threads.sendTurn(id, `elsewhere ${till} third`)
      yield* idle(id)
      assert.deepStrictEqual([(yield* thread(app, id)).projectId, (yield* thread(app, id)).moveLine], [projectId, null])
    }).pipe(Effect.scoped),
  )

  it.live('asks otherwise, also after a restart, and waits for the end of a turn', () =>
    Effect.gen(function* () {
      const { app, folder, launch, till } = yield* start()
      const id = yield* app.newThread
      yield* app.threads.sendTurn(id, `elsewhere ${till} first`)
      yield* isAt(app, id, 'Asks')
      const asks = { _tag: 'Asks', folder: till, repo: till, waits: false } as const
      assert.deepStrictEqual((yield* thread(app, id)).moveLine, asks)
      yield* app.quit

      const next = yield* launch
      assert.deepStrictEqual((yield* thread(next, id)).moveLine, asks)
      yield* next.threads.sendTurn(id, 'wait')
      yield* next.until(thread(next, id), ({ state }) => state._tag === 'Running')
      yield* next.threads.answerMove(id, 'go')
      const waiting = yield* thread(next, id)
      assert.deepStrictEqual([waiting.projectId, waiting.moveLine?.waits], [next.projectId, true])
      yield* next.threads.interrupt(id)
      yield* isAt(next, id, 'Moved')
      const { projectId } = yield* thread(next, id)
      assert.strictEqual((yield* next.threads.findProject(projectId)).path, till)

      // Whoever writes on stays.
      yield* next.threads.sendTurn(id, 'write here')
      yield* next.idle(id)
      assert.isTrue(existsSync(join(till, 'here')))
      assert.isNull((yield* thread(next, id)).moveLine)

      const other = yield* next.newThread
      yield* next.threads.sendTurn(other, `elsewhere ${till} a`)
      yield* isAt(next, other, 'Asks')
      yield* next.threads.answerMove(other, 'dismiss')
      yield* next.threads.sendTurn(other, `elsewhere ${till} b`)
      yield* next.idle(other)
      assert.isNull((yield* thread(next, other)).moveLine)
      assert.isTrue(existsSync(folder))
      yield* next.quit
    }).pipe(Effect.scoped),
  )

  it.live('leaves what its agent runs alone, goes to a worktree too, and never by itself twice', () =>
    Effect.gen(function* () {
      const { app, folder, git, till } = yield* start()
      const { idle, newThread, projectId, threads } = app
      const { id: other } = yield* threads.addProject(till)
      const id = yield* newThread
      yield* threads.setPermission(id, 'full')
      yield* threads.sendTurn(id, `elsewhere ${till} a serving`)
      yield* isAt(app, id, 'Moved')
      assert.lengthOf((yield* thread(app, id)).background, 1)
      yield* threads.sendTurn(id, 'say hello')
      yield* idle(id)
      assert.lengthOf((yield* thread(app, id)).background, 1)
      assert.isTrue(yield* threads.isNeeded(id))

      git('worktree', 'add', '-q', '../shop-two')
      const two = join(folder, '../shop-two')
      yield* threads.sendTurn(id, `elsewhere ${two} b`)
      yield* isAt(app, id, 'Asks')
      yield* threads.answerMove(id, 'go')
      const moved = yield* thread(app, id)
      assert.deepStrictEqual([moved.projectId, moved.worktree?.path], [projectId, two])
      assert.deepStrictEqual(moved.moveLine?._tag === 'Moved' && moved.moveLine.from, {
        projectId: other,
        worktree: null,
      })

      // Both repos have snapshots of it, which go with it.
      const refs = (cwd: string) =>
        execFileSync('git', ['for-each-ref', '--format=%(refname)'], { cwd, encoding: 'utf8' })
      yield* app
        .until(
          Effect.sync(() => refs(till)),
          (all) => all.includes(id),
        )
        .pipe(Effect.timeoutOption('1 second'))
      yield* threads.deleteThread(id)
      yield* app.until(
        Effect.sync(() => refs(till) + refs(folder)),
        (all) => !all.includes(id),
      )
    }).pipe(Effect.scoped),
  )

  it.live('follows the rules of its new project, and tells a fork nothing of it', () =>
    Effect.gen(function* () {
      const { app, places, till } = yield* start()
      const { idle, itemsOf, projectId, store, threads } = app
      const { id: other } = yield* threads.addProject(till)
      const rule = (line: string, of: typeof other) =>
        store.saveNeverRule({ id: NeverRuleId.make(line), projectId: of, command: line, instead: '' })
      yield* rule('make old', projectId)
      yield* rule('make new', other)
      const id = yield* app.newThread
      yield* threads.setPermission(id, 'full')
      // With the process that still has the server.
      yield* threads.sendTurn(id, `elsewhere ${till} a serving`)
      yield* isAt(app, id, 'Moved')
      assert.strictEqual(yield* places[0] ?? Effect.succeed(''), till)
      const fork = yield* threads.forkThread(id, null)
      assert.deepStrictEqual([fork.projectId, fork.moveLine], [other, null])
      yield* threads.sendTurn(id, 'approve run make new')
      yield* idle(id)
      const last = (yield* itemsOf(id)).findLast(({ content }) => content._tag === 'Command')
      assert.strictEqual(last?.status, 'declined')
    }).pipe(Effect.scoped),
  )

  it.live('counts only what it did itself since it came to its folder', () =>
    Effect.gen(function* () {
      const { app, folder, git } = yield* start()
      const { idle, newThread, projectId, threads } = app
      git('worktree', 'add', '-q', '../shop-two')
      const two = { path: join(folder, '../shop-two'), base: 'basket' }
      const say = (id: ThreadId, text: string) => Effect.andThen(threads.sendTurn(id, text), idle(id))
      const isIn = Effect.fnUntraced(function* (id: ThreadId, worktree: string | null) {
        const { moveLine, projectId: project, worktree: own } = yield* thread(app, id)
        assert.deepStrictEqual([moveLine, project, own?.path ?? null], [null, projectId, worktree])
      })

      const first = yield* newThread
      yield* say(first, `elsewhere ${folder} first`)
      const fork = yield* threads.forkThread(first, null)
      yield* threads.moveThread(fork.id, two)
      yield* say(fork.id, 'say hello')
      yield* isIn(fork.id, two.path)

      // Its agent went to a worktree and did nothing there yet.
      yield* threads.setPermission(first, 'full')
      yield* say(first, `enter ${two.path}`)
      yield* isIn(first, two.path)
      yield* say(first, `elsewhere ${two.path} there`)
      yield* say(first, `enter ${folder}`)
      yield* isIn(first, null)
    }).pipe(Effect.scoped),
  )

  it.live(
    'no longer asks about a repo once its agent went to a worktree, and a fork not about one that was refused',
    () =>
      Effect.gen(function* () {
        const { app, folder, git, till } = yield* start()
        const { idle, newThread, threads } = app
        git('worktree', 'add', '-q', '../shop-two')
        const id = yield* newThread
        yield* threads.sendTurn(id, `elsewhere ${till} first`)
        yield* isAt(app, id, 'Asks')
        yield* threads.sendTurn(id, `enter ${join(folder, '../shop-two')}`)
        yield* idle(id)
        assert.isNull((yield* thread(app, id)).moveLine)

        yield* threads.sendTurn(id, `elsewhere ${till} second`)
        yield* isAt(app, id, 'Asks')
        yield* threads.answerMove(id, 'dismiss')
        const fork = yield* threads.forkThread(id, null)
        // The first one only hands over.
        for (const text of ['say hello', `elsewhere ${till} third`]) {
          yield* threads.sendTurn(fork.id, text)
          yield* idle(fork.id)
        }
        assert.isNull((yield* thread(app, fork.id)).moveLine)
      }).pipe(Effect.scoped),
  )

  it.live('has no runs to tell of from before it came to its folder', () =>
    Effect.gen(function* () {
      const { app, folder, git, till } = yield* start()
      const { care, idle, itemsOf, newThread, projectId, threads } = app
      yield* threads.addProject(till)
      yield* care.SetCheckCommand({ projectId, command: 'test -e never' })
      const say = (id: ThreadId, text: string) =>
        Effect.gen(function* () {
          yield* threads.sendTurn(id, text)
          yield* idle(id)
          yield* app.settled
        })
      const runsOf = Effect.fnUntraced(function* (id: ThreadId) {
        const { cameAfter, projectId } = yield* thread(app, id)
        return seenRuns(yield* itemsOf(id), yield* threads.folderOf({ projectId, threadId: id }), cameAfter)
      })
      const red = ['`test -e never` failed when it last ran.']

      const id = yield* newThread
      yield* threads.setPermission(id, 'full')
      yield* say(id, 'write one')
      assert.deepStrictEqual(yield* runsOf(id), red)
      yield* say(id, `elsewhere ${till} two`)
      assert.strictEqual((yield* thread(app, id)).moveLine?._tag, 'Moved')
      assert.deepStrictEqual(yield* runsOf(id), [])

      // One whose worktree is gone.
      git('worktree', 'add', '-q', '../shop-two')
      const two = join(folder, '../shop-two')
      const lost = yield* newThread
      yield* threads.moveThread(lost, { path: two, base: null })
      yield* say(lost, 'write three')
      assert.deepStrictEqual(yield* runsOf(lost), red)
      git('worktree', 'remove', '--force', '../shop-two')
      yield* threads.moveThread(lost, null)
      assert.deepStrictEqual(yield* runsOf(lost), [])
      yield* app.quit
    }).pipe(Effect.scoped),
  )

  const refsOf = (cwd: string) =>
    execFileSync('git', ['for-each-ref', '--format=%(refname)'], { cwd, encoding: 'utf8' })

  it.live('no longer hears of the pull request that it left, also when GitHub was just asked', () =>
    Effect.gen(function* () {
      const { app, folder, gitHub, till } = yield* start()
      const { care, newThread, story, threads } = app
      const id = yield* newThread
      yield* threads.sendTurn(id, `elsewhere ${till} first`)
      yield* isAt(app, id, 'Asks')
      const answers = join(folder, '../answers')
      const broken = rawPullRequest({ commits: checksOf([checkRun('unit', 'FAILURE')]) })
      gitHub.set({ pullRequests: [broken], failedLog: 'expected 2', waitsFor: answers })
      const asked = gitHub.calls().length
      yield* care.LookAfter({ threadId: id, pullRequest: 12 })
      yield* app.until(
        Effect.sync(() => gitHub.calls().length),
        (calls) => calls > asked,
      )
      yield* threads.answerMove(id, 'go')
      writeFileSync(answers, '')
      yield* Effect.sleep('2 seconds')
      assert.notInclude(yield* story(id), 'pullRequest')
      assert.isNull((yield* app.state).threads[id]?.pullRequest)
    }).pipe(Effect.scoped),
  )

  it.live('sends nothing that is queued once the user stops it while it looks where the work was', () =>
    Effect.gen(function* () {
      const { app, folder, gitHub, till } = yield* start()
      const { newThread, threads } = app
      const id = yield* newThread
      const [looks, goOn] = [join(folder, '../looks'), join(folder, '../go-on')]
      const git = execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim()
      writeFileSync(
        join(gitHub.dir, 'git'),
        `#!/bin/sh
case "$*" in *--format=%ct*) touch '${looks}'; until [ -e '${goOn}' ] || [ ! -d '${till}' ]; do sleep 0.1; done ;; esac
exec '${git}' "$@"
`,
      )
      chmodSync(join(gitHub.dir, 'git'), 0o755)
      yield* threads.sendTurn(id, `elsewhere ${till} first`)
      yield* threads.queueMessage(id, { text: 'write second', images: [] }, 'afterTurn')
      yield* app.until(
        Effect.sync(() => existsSync(looks)),
        (is) => is,
      )
      yield* threads.interrupt(id)
      writeFileSync(goOn, '')
      yield* app.idle(id)
      yield* app.settled
      assert.lengthOf((yield* thread(app, id)).queue, 1)
      assert.isTrue(yield* threads.isHalted(id))
      assert.isFalse(existsSync(join(till, 'second')) || existsSync(join(folder, 'second')))
    }).pipe(Effect.scoped),
  )

  it.live('hands over what was said when its conversation is still under the folder that it left', () =>
    Effect.gen(function* () {
      const { app, till } = yield* start()
      const { idle, itemsOf, newThread, threads } = app
      const last = (id: ThreadId) =>
        Effect.map(itemsOf(id), (items) => {
          const content = items.findLast(({ content }) => content._tag === 'AgentMessage')?.content
          return content?._tag === 'AgentMessage' ? content.text : ''
        })
      const id = yield* newThread
      yield* threads.sendTurn(id, 'say one')
      yield* idle(id)
      yield* threads.sendTurn(id, `elsewhere ${till} first`)
      yield* isAt(app, id, 'Asks')
      yield* threads.answerMove(id, 'go')
      const second = (yield* itemsOf(id)).findLast(({ content }) => content._tag === 'UserMessage')
      const fork = yield* threads.forkThread(id, second?.id ?? null)
      const { account } = yield* thread(app, id)
      for (const other of [AccountId.make(account === 'codex' ? 'claude' : 'codex'), account]) {
        yield* threads.configureThread(id, other, (yield* thread(app, id)).settings)
        yield* threads.sendTurn(id, 'hello')
        yield* idle(id)
      }
      yield* threads.sendTurn(fork.id, 'hello')
      yield* idle(fork.id)
      for (const chat of [id, fork.id]) assert.match(yield* last(chat), /^Echo: /)
    }).pipe(Effect.scoped),
  )

  it.live('knows the repos that it left or refused by where they are now', () =>
    Effect.gen(function* () {
      const { app: first, folder, launch, till } = yield* start()
      const [id, refusing] = [yield* first.newThread, yield* first.newThread]
      for (const chat of [id, refusing]) {
        yield* first.threads.sendTurn(chat, `elsewhere ${till} first`)
        yield* isAt(first, chat, 'Asks')
      }
      yield* first.threads.answerMove(id, 'go')
      yield* first.threads.answerMove(refusing, 'dismiss')
      assert.include(refsOf(folder), id)
      yield* first.quit

      const app = yield* launch
      const { projectId: other } = yield* thread(app, id)
      // One of them is open by then.
      yield* app.itemsOf(id)
      const [shop, there] = [join(folder, '../shop-now'), join(folder, '../till-now')]
      renameSync(folder, shop)
      renameSync(till, there)
      yield* app.threads.moveProject((yield* thread(app, refusing)).projectId, shop)
      yield* app.threads.moveProject(other, there)
      // The first one only hands over. Then twice, as the steps from before name a folder that is gone.
      for (const text of ['say hello', `elsewhere ${there} second`, `elsewhere ${there} third`]) {
        yield* app.threads.sendTurn(refusing, text)
        yield* app.idle(refusing)
      }
      assert.isNull((yield* thread(app, refusing)).moveLine)
      yield* app.threads.deleteThread(id)
      yield* app
        .until(
          Effect.sync(() => refsOf(shop)),
          (all) => !all.includes(id),
        )
        .pipe(Effect.timeout('10 seconds'))
      yield* app.quit
    }).pipe(Effect.scoped),
  )
})
