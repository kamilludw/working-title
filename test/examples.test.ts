import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { Example } from '../src/backend/examples/Examples.ts'
import { ItemId, type Permission, type ThreadId } from '../src/shared/domain.ts'
import { rowsText, sameText, splitRows } from '../src/shared/examples.ts'
import { toMarkdown } from '../src/shared/markdown.ts'
import { NeverRuleId } from '../src/shared/rpc/neverRun.ts'
import { pretending } from './agents.ts'
import { setupWith } from './careSetup.ts'

type Built = Effect.Success<ReturnType<typeof setupWith>>
type App = Effect.Success<Built['launch']>

/** What the app has open there, or left. */
const foldersOfOurs = () => readdirSync('/private/tmp').filter((name) => name.startsWith(`hearthside-${process.pid}-`))
const TAX = (rounded: string) => `exports.total = (n) => ${rounded}\n`
const PER_ITEM = TAX('(n * Math.round(35 * 1.19) / 100).toFixed(2)')
const PER_ORDER = TAX('(Math.round(n * 35 * 1.19) / 100).toFixed(2)')
const SUM = 'node packages/app/sum.js'

/** In the command line of what a test leaves running. */
const LEFT = `left-by-${process.pid}`
const isLeft = () => execFileSync('ps', ['-axo', 'command'], { encoding: 'utf8' }).includes(`: ${LEFT}`)

/** A shop whose app uses the package beside it by its name, as workspaces do. */
const setup = Effect.gen(function* () {
  const built = yield* setupWith(pretending, true)
  const { folder, git } = built
  const write = (path: string, text: string) => writeFileSync(join(folder, path), text)
  for (const path of ['packages/app', 'packages/tax', 'node_modules/@acme'])
    mkdirSync(join(folder, path), { recursive: true })
  write('.gitignore', 'node_modules\n.env\n')
  write('.env', 'KEY=secret\n')
  write('packages/tax/index.js', PER_ITEM)
  write('packages/app/sum.js', `console.log('€' + require('@acme/tax').total(Number(process.argv[2])))\n`)
  symlinkSync('../../packages/tax', join(folder, 'node_modules/@acme/tax'))
  git('add', '.')
  git('-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-qm', 'shop')
  return built
})
const chat = Effect.fnUntraced(function* (app: App, permission: Permission = 'full') {
  const id = yield* app.newThread
  yield* app.threads.setPermission(id, permission)
  return id
})
const show = (
  examples: ReadonlyArray<Example>,
  more: { readonly write?: object; readonly later?: object; readonly says?: string } = {},
) => `example ${JSON.stringify({ examples, write: { 'packages/tax/index.js': PER_ORDER }, ...more })}`
const tables = (app: App, id: ThreadId) =>
  Effect.map(app.itemsOf(id), (all) =>
    all.flatMap(({ content }) => (content._tag === 'Examples' ? [content.rows] : [])),
  )
const heard = (app: App, id: ThreadId) =>
  Effect.map(app.itemsOf(id), (all) => {
    const tool = all.findLast(({ content }) => content._tag === 'Tool')?.content
    return tool?._tag === 'Tool' ? tool.output : ''
  })
const work = Effect.fnUntraced(function* (app: App, id: ThreadId, text: string) {
  yield* app.threads.sendTurn(id, text)
  yield* app.settled
})
const test = (name: string, run: (built: Built, app: App) => Effect.Effect<void, unknown>) =>
  it.live(
    name,
    () =>
      Effect.gen(function* () {
        const built = yield* setup
        const app = yield* built.launch
        yield* run(built, app)
        yield* app.quit
        assert.deepStrictEqual(foldersOfOurs(), [])
      }).pipe(Effect.scoped),
    120_000,
  )
const THREE: Example = { label: '3 pens', command: `${SUM} 3` }
const ONE: Example = { label: 'One pen', command: `${SUM} 1` }

describe('examples of what a change does', () => {
  test('run on the old files with what is beside them, and leave out what leads back to the new ones', ({
    folder,
  }, app) =>
    Effect.gen(function* () {
      symlinkSync(join(folder, 'packages/tax'), join(folder, 'node_modules/@acme/direct'))
      const id = yield* chat(app)
      const direct = { label: 'Direct', command: `node -p "'€' + require('@acme/direct').total(3)"` }
      yield* work(app, id, show([THREE, ONE, direct], { says: 'Rounded per order.' }))
      assert.deepStrictEqual(yield* tables(app, id), [
        [
          { label: '3 pens', before: '€1.26', now: '€1.25' },
          { label: 'One pen', before: '€0.42', now: '€0.42' },
        ],
      ])
      const told = yield* heard(app, id)
      assert.include(
        told,
        '- 3 pens: €1.26 → €1.25\n- One pen: €0.42, as before\n\nLeft out:\n- Direct: failed on the old',
      )
      // The table is no news of its own.
      assert.deepStrictEqual(app.told(), ['Rounded per order.'])
      assert.strictEqual((yield* app.itemsOf(id)).at(-1)?.content._tag, 'Examples')
      yield* work(app, id, 'say more')
      assert.lengthOf(yield* tables(app, id), 1)
    }))

  test('tell of the files as the turn left them', (_, app) =>
    Effect.gen(function* () {
      const id = yield* chat(app)
      yield* work(app, id, show([THREE], { later: { 'packages/tax/index.js': TAX("'9.99'") } }))
      assert.include(yield* heard(app, id), '€1.26 → €1.25')
      assert.deepStrictEqual(yield* tables(app, id), [[{ label: '3 pens', before: '€1.26', now: '€9.99' }]])
      yield* work(app, id, show([THREE], { later: { 'packages/tax/index.js': 'throw new Error("no tax")' } }))
      assert.deepStrictEqual((yield* tables(app, id))[1], [
        { label: '3 pens', before: '€9.99', now: { fails: 'Error: no tax' } },
      ])
    }))

  test('take a script of several lines', (_, app) =>
    Effect.gen(function* () {
      const id = yield* chat(app)
      const command = `node - 3 <<'EOF'
const { total } = require('@acme/tax')
console.log('€' + total(Number(process.argv[2])))
EOF`
      yield* work(app, id, show([{ label: '3 pens', command }]))
      assert.include(yield* heard(app, id), '- 3 pens: €1.26 → €1.25')
    }))

  test('show a price as it looks, not how its space is made', (_, app) =>
    Effect.gen(function* () {
      const id = yield* chat(app)
      const price = "Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' })"
      yield* work(
        app,
        id,
        show([{ label: '3 pens', command: `node -p "${price}.format(require('@acme/tax').total(3))"` }]),
      )
      assert.deepStrictEqual(yield* tables(app, id), [[{ label: '3 pens', before: '1,26 €', now: '1,25 €' }]])
    }))

  test('say what went wrong, however it was thrown', (_, app) =>
    Effect.gen(function* () {
      const id = yield* chat(app)
      const thrown = [
        "throw Object.assign(new Error('no rate for FR'), { name: 'NoRate', stack: 'NoRate: no rate for FR\\n    at x.js:1:1' })",
        "throw 'no rate'",
        'throw new Error()',
        "Promise.reject('no rate')",
        "throw new TypeError('no rate')",
      ]
      const cases = thrown.map((code, at) => `if (n === ${at}) { ${code} }`).join('\n')
      const examples = thrown.map((_, at) => ({ label: `${at}`, command: `${SUM} ${at}` }))
      yield* work(
        app,
        id,
        show(examples, { write: { 'packages/tax/index.js': `exports.total = (n) => { ${cases} }` } }),
      )
      const [rows] = yield* tables(app, id)
      assert.deepStrictEqual(
        rows?.map(({ now }) => now),
        [
          'NoRate: no rate for FR',
          'no rate',
          'Error',
          'UnhandledPromiseRejection: "no rate".',
          'TypeError: no rate',
        ].map((fails) => ({ fails })),
      )
    }))

  test('run only after the yes without Full access', (_, app) =>
    Effect.gen(function* () {
      const id = yield* chat(app, 'edit')
      const answer = Effect.fnUntraced(function* (given: 'accept' | 'decline') {
        yield* app.until(app.threads.findThread(id), ({ state }) => state._tag === 'AwaitingApproval')
        const [approval] = (yield* app.threads.peek(id))?.approvals ?? []
        if (approval?._tag !== 'Action') return assert.fail('no question')
        assert.strictEqual(approval.detail, `# 3 pens\n${SUM} 3`)
        assert.deepStrictEqual(foldersOfOurs(), [])
        yield* app.threads.respond(id, approval.id, given)
        yield* app.settled
      })
      yield* app.threads.sendTurn(id, show([THREE]))
      yield* answer('decline')
      assert.include(yield* heard(app, id), 'said no')
      assert.deepStrictEqual(yield* tables(app, id), [])
      yield* app.threads.sendTurn(id, show([THREE], { write: { 'packages/tax/index.js': TAX("'2.00'") } }))
      yield* answer('accept')
      assert.deepStrictEqual(yield* tables(app, id), [[{ label: '3 pens', before: '€1.25', now: '€2.00' }]])
      // Nobody is there to agree.
      const apart = { worksApart: false }
      const alone = show([THREE], { write: { 'packages/tax/index.js': TAX("'3.00'") } })
      yield* app.threads.sendTurn(id, alone, [], 'followUp', undefined, undefined, apart)
      yield* app.settled
      assert.include(yield* heard(app, id), 'Error: the user was not asked')
      assert.lengthOf(yield* tables(app, id), 1)
    }))

  test('come to nothing when the chat goes on first', (_, app) =>
    Effect.gen(function* () {
      const id = yield* chat(app)
      yield* app.threads.sendTurn(id, show([{ label: 'Slow', command: 'sleep 1; echo done' }]))
      yield* app.idle(id)
      yield* work(app, id, 'say more')
      assert.include(yield* heard(app, id), 'Slow: done, as before')
      assert.deepStrictEqual(yield* tables(app, id), [])
    }))

  test('change nothing, reach nobody and leave nothing running', ({ folder }, app) =>
    Effect.gen(function* () {
      const id = yield* chat(app)
      const of = (command: string) => ({ label: command, command })
      // Each leaves the group that it began in. macOS tells nobody the variables of its own `sh`.
      const away = (program: string, flag: string, script: string) =>
        `node -e "require('node:child_process').spawn('${program}', ['${flag}', '${script} // : ${LEFT}'], { detached: true, stdio: 'ignore' }).unref(); console.log('pid')"`
      const net = `node -e "require('node:net').connect(9, '127.0.0.1').on('error', (e) => console.log(e.code))"`
      yield* work(
        app,
        id,
        show([
          of('echo x > packages/new.txt'),
          of('echo $RANDOM$RANDOM$RANDOM'),
          of('echo null'),
          of('printf "a\\nb"'),
          of('cat .env'),
          of(net),
          of(away('node', '-e', 'setTimeout(() => {}, 60000)')),
          of(away('sh', '-c', 'sleep 60; echo')),
          of(`set -m; sh -c 'sleep 60; : ${LEFT}' > /dev/null 2>&1 & echo job`),
          of('sleep 300 & echo $TMPDIR > $TMPDIR/a; echo "$(printenv NODE_FOR) written"'),
        ]),
      )
      const told = yield* heard(app, id)
      for (const part of [
        'new.txt: failed on the old files: ',
        'RANDOM: prints something else each time on the old files',
        'echo null: prints only null',
        'prints more than one line, on the old files',
        'cat .env: failed',
      ])
        assert.include(told, part)
      const [rows] = yield* tables(app, id)
      assert.deepStrictEqual(
        rows?.map(({ now }) => now),
        ['EPERM', 'pid', 'pid', 'job', 'written'],
      )
      assert.isFalse(isLeft())
      assert.isFalse(existsSync(join(folder, 'packages/new.txt')))
      assert.strictEqual(readFileSync(join(folder, '.env'), 'utf8'), 'KEY=secret\n')
    }))

  test('are refused when a rule or the change speaks against it', ({ folder, git }, app) =>
    Effect.gen(function* () {
      const id = yield* chat(app)
      yield* work(app, id, show([THREE], { write: {} }))
      assert.include(yield* heard(app, id), 'Error: nothing has changed')
      yield* work(app, id, show([{ label: 'x', command: 'git push' }]))
      assert.include(yield* heard(app, id), 'Error: `git push` may reach others')
      yield* work(app, id, show([]))
      assert.include(yield* heard(app, id), 'Error: give 1 to 12 examples')
      yield* app.store.saveNeverRule({ id: NeverRuleId.make('r'), projectId: null, command: 'node', instead: '' })
      yield* work(app, id, show([THREE]))
      assert.include(yield* heard(app, id), 'never run “node”')
      assert.deepStrictEqual(yield* tables(app, id), [])
      assert.strictEqual(git('status', '--porcelain').trim(), 'M packages/tax/index.js')
      assert.isTrue(existsSync(join(folder, '.env')))
    }))

  test('go with a quit in the middle', (_, app) =>
    Effect.gen(function* () {
      const id = yield* chat(app)
      yield* app.threads.sendTurn(id, show([{ label: 'Slow', command: 'sleep 15; echo done' }]))
      yield* app.until(Effect.sync(foldersOfOurs), (all) => all.length > 0)
      yield* Effect.promise(() => setTimeout(500))
    }))
})

it.live('what a crash left goes at the next start, and a tracked .env is never copied', () =>
  Effect.gen(function* () {
    const { folder, git, launch } = yield* setup
    const left = `/private/tmp/hearthside-${spawnSync('true').pid}-abc123`
    mkdirSync(left)
    git('add', '-f', '.env')
    writeFileSync(join(folder, 'packages/app/.env.local'), 'KEY=secret')
    const app = yield* launch
    const id = yield* chat(app)
    yield* work(app, id, show([THREE, { label: 'Files', command: 'echo $(ls -A . packages/app)' }]))
    assert.include(yield* heard(app, id), '- Files: .: .gitignore node_modules packages packages/app: sum.js → ')
    assert.isFalse(existsSync(left))
    yield* app.quit
  }).pipe(Effect.scoped),
)

it('says how many stayed the same', () => {
  const row = (before: string, now: string) => ({ label: 'a', before, now })
  assert.strictEqual(sameText(splitRows([row('1', '2'), row('1', '1')])), 'Same on 1 more')
  assert.strictEqual(sameText(splitRows([row('1', '1')])), 'Same on 1 example')
  assert.strictEqual(rowsText([{ label: 'a', before: '1', now: { fails: 'x' } }]), '- a: 1 → fails: x')
})

it('are a table in Markdown, whatever is in them', () => {
  const content = { _tag: 'Examples', rows: [{ label: 'a|b', before: '<i>', now: { fails: '*' } }] } as const
  const items = [{ id: ItemId.make('e'), status: 'completed', content }] as const
  const text = toMarkdown({ title: 'x', items }, { full: false })
  assert.include(text, '| Example | Before | Now |\n| --- | --- | --- |\n| a\\|b | \\<i\\> | fails: \\* |')
})
