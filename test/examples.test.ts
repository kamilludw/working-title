import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, hostname, userInfo } from 'node:os'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Exec } from '../src/backend/Exec.ts'
import type { Example } from '../src/backend/examples/Examples.ts'
import { makeIsPrivate } from '../src/backend/examples/privacy.ts'
import { LoginEnv } from '../src/backend/LoginEnv.ts'
import { ItemId, type Permission, type ThreadId } from '../src/shared/domain.ts'
import { rowsText, sameText, splitRows } from '../src/shared/examples.ts'
import { examplesForGitHub, toMarkdown, withoutExamples } from '../src/shared/markdown.ts'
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
  more: { readonly write?: object; readonly later?: object; readonly says?: string; readonly since?: 'branch' } = {},
) => `example ${JSON.stringify({ examples, write: { 'packages/tax/index.js': PER_ORDER }, ...more })}`
const tables = (app: App, id: ThreadId) =>
  Effect.map(app.itemsOf(id), (all) =>
    all.flatMap(({ content }) =>
      content._tag === 'Examples' ? [content.rows.map(({ command: _, ...row }) => row)] : [],
    ),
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

  test('are run again for a pull request, on where the branch began and on its last commit', ({ folder, git }, app) =>
    Effect.gen(function* () {
      const commit = (text: string, message: string) => {
        writeFileSync(join(folder, 'packages/tax/index.js'), text)
        git('-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-qam', message)
      }
      git('branch', 'main')
      const id = yield* chat(app)
      const gone = { label: 'Gone', command: `node -p "require('@acme/tax').old(1)"` }
      const pull = (more: ReadonlyArray<Example> = []) => work(app, id, show(more, { since: 'branch', write: {} }))
      yield* pull()
      assert.include(yield* heard(app, id), 'nothing is committed on this branch yet')

      commit(`${PER_ITEM}exports.old = () => 'here'\n`, 'One')
      // Of the first of three commits, and what is only true of that.
      yield* work(app, id, show([THREE, ONE, gone], { write: { 'packages/tax/index.js': PER_ORDER } }))
      yield* pull()
      assert.include(yield* heard(app, id), '\n\nSame on 2 examples.\n\nNot in it')
      assert.include(yield* heard(app, id), '- Gone: failed on the old files: TypeError')
      yield* work(app, id, show([THREE, ONE], { write: { 'packages/tax/index.js': PER_ORDER } }))
      commit(PER_ORDER, 'Two')
      writeFileSync(join(folder, 'package-lock.json'), '{}')
      git('add', 'package-lock.json')
      commit(TAX('(n * 2).toFixed(2)'), 'Three')
      // Not committed.
      writeFileSync(join(folder, 'packages/tax/index.js'), TAX("'9.99'"))
      const before = (yield* tables(app, id)).length
      yield* pull([
        { label: 'Nobody', command: 'echo "a|b\\`c @name"' },
        { label: 'Home', command: 'echo "$HOME/shop"' },
        { label: 'Slow', command: 'sleep 30; echo done' },
      ])
      const told = yield* heard(app, id)
      assert.include(told, 'End the description with this, as it is:\n\n**Before and now**\n\n| Example |')
      assert.include(told, '\n| 3 pens | `€1.26` | `€6.00` |\n| One pen | `€0.42` | `€2.00` |\n')
      assert.include(told, '\n\nSame on 1 more.\n\nBoth ran with the packages installed now.\n\nNot in it')
      assert.include(told, '- Slow: failed on the old files: takes more than 20 seconds')
      assert.include(told, '- Home: shows a path, name or key of this computer')
      assert.notInclude(told, homedir())
      assert.notInclude(told, '9.99')
      assert.lengthOf(yield* tables(app, id), before)
      assert.include(git('status', '--porcelain'), ' M packages/tax/index.js')
    }))

  test('leave out of a pull request what the branch it went on from did, once that is merged', ({ folder, git }, app) =>
    Effect.gen(function* () {
      const file = join(folder, 'packages/tax/index.js')
      const commit = (text: string, message: string) => {
        writeFileSync(file, text)
        git('add', 'packages/tax/index.js')
        git('-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-qm', message)
      }
      const began = git('rev-parse', 'HEAD').trim()
      git('checkout', '-q', '--', '.')
      git('checkout', '-qb', 'parent')
      commit(PER_ORDER, 'Parent')
      git('update-ref', 'refs/remotes/origin/parent', 'HEAD')
      // Merged as another commit, which the child was rebased onto. Git keeps the parent's branch.
      git('checkout', '-q', '-B', 'main', began)
      commit(PER_ORDER, 'Parent (#1)')
      git('update-ref', 'refs/remotes/origin/main', 'HEAD')
      git('checkout', '-qb', 'child')
      git('config', 'branch.child.gh-merge-base', 'parent')
      git('config', 'branch.child.hearthside-parent', 'parent')
      commit(`${PER_ORDER}exports.more = () => 1\n`, 'Child')
      const id = yield* chat(app)
      yield* work(app, id, show([THREE], { since: 'branch', write: {} }))
      assert.include(yield* heard(app, id), 'Same on 1 example.')
    }))

  test('ask for a pull request only about what never ran in the chat', ({ folder, git }, app) =>
    Effect.gen(function* () {
      git('branch', 'main')
      const id = yield* chat(app)
      yield* work(app, id, show([THREE]))
      git('-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-qam', 'Per order')
      yield* app.threads.setPermission(id, 'edit')
      const pull = (more: ReadonlyArray<Example> = []) => show(more, { since: 'branch', write: {} })
      yield* work(app, id, pull())
      assert.include(yield* heard(app, id), '| 3 pens | `€1.26` | `€1.25` |')
      yield* app.threads.sendTurn(id, pull([ONE]))
      yield* app.until(app.threads.findThread(id), ({ state }) => state._tag === 'AwaitingApproval')
      const [approval] = (yield* app.threads.peek(id))?.approvals ?? []
      if (approval?._tag !== 'Action') return assert.fail('no question')
      assert.strictEqual(approval.detail, `# One pen\n${SUM} 1`)
      yield* app.threads.respond(id, approval.id, 'accept')
      yield* app.settled
      assert.include(yield* heard(app, id), 'Same on 1 more.')
      yield* work(app, id, pull([ONE]))
      assert.include(yield* heard(app, id), 'Same on 1 more.')
      yield* app.store.saveNeverRule({ id: NeverRuleId.make('r'), projectId: null, command: 'node', instead: '' })
      yield* work(app, id, pull())
      assert.include(yield* heard(app, id), 'never run “node”')
      assert.isTrue(existsSync(folder))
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

describe('in the description of a pull request', () => {
  const row = (label: string, before: string, now = before) => ({ label, before, now })
  /** The cells of its rows, and what in them is code, as GitHub reads it. */
  const read = (text: string) => {
    const html = renderToStaticMarkup(createElement(Markdown, { remarkPlugins: [remarkGfm] }, text))
    const plain = (part: string) =>
      part.replace(/&(\w+|#x27);/g, (_, name) => ({ lt: '<', gt: '>', amp: '&', quot: '"' })[name as 'lt'] ?? "'")
    return {
      html,
      rows: [...html.matchAll(/<tr>(.*?)<\/tr>/gs)]
        .slice(1)
        .map(([, cells = '']) =>
          [...cells.matchAll(/<td>(.*?)<\/td>/gs)].map(([, cell = '']) =>
            cell.startsWith('<code>') ? [plain(cell.replace(/<\/?code>/g, ''))] : plain(cell),
          ),
        ),
    }
  }
  it('every value stays in its cell, and mentions nobody', () => {
    const values = ['a|b', '|', '`', '``a`', '`a|', 'a\\\\|b', '\\', '@name', '#12', '<b>x</b>', '*a*', 'x'.repeat(200)]
    const { html, rows } = read(
      examplesForGitHub(
        values.map((value) => row('One', value, `${value}!`)),
        false,
      ),
    )
    assert.deepStrictEqual(
      rows,
      values.map((value) => ['One', [value], [`${value}!`]]),
    )
    assert.notInclude(html, '<b>')
    // This one can only be told with one more backslash.
    assert.lengthOf(read(examplesForGitHub([row('One', 'a\\|b', '2')], false)).rows[0] ?? [], 3)
    const labels = ['for @name', 'as in #12', 'a|b', '*a* <i>', 'Plain']
    assert.deepStrictEqual(
      read(
        examplesForGitHub(
          labels.map((label) => row(label, '1', '2')),
          false,
        ),
      ).rows.map(([label]) => label),
      [['for @name'], ['as in #12'], ['a|b'], '*a* <i>', 'Plain'],
    )
  })
  it('only the number stands there when nothing differs, and nothing without examples', () => {
    assert.strictEqual(examplesForGitHub([], true), '')
    const same = Array.from({ length: 12 }, () => row('a', '1'))
    assert.strictEqual(examplesForGitHub(same, false), '**Before and now**\n\nSame on 12 examples.')
  })
  it('is taken out again, and nothing else', () => {
    const all = [[row('a', '1')], [row('a|b', '1', '2')], [row('a', '1', '2'), row('b', '1')]]
    for (const rows of all)
      for (const newPackages of [true, false]) {
        const text = examplesForGitHub(rows, newPackages)
        assert.strictEqual(withoutExamples(`Round it.\n\n${text}`), 'Round it.')
        assert.strictEqual(withoutExamples(text), '')
        assert.strictEqual(withoutExamples(`Round it.\n\n${text}\n\nMore.`), 'Round it.\n\n\nMore.')
      }
    assert.strictEqual(
      withoutExamples('It is **Before and now**\n\nas before'),
      'It is **Before and now**\n\nas before',
    )
  })
})

it.effect('what must not go public is told by paths, names, keys and variables of the user', () =>
  Effect.gen(function* () {
    const env = { HOME: '/Volumes/ana', SHOP_TOKEN: 'correct-horse', SHORT: 'pens', LANG: 'en_GB.UTF-8' }
    const isPrivate = yield* makeIsPrivate('/').pipe(
      Effect.provide(Exec.layer.pipe(Layer.provideMerge(Layer.succeed(LoginEnv, Effect.succeed(env))))),
    )
    const secret = [
      ...['/Users/ben/shop', 'file:///home/ben/x', '/volumes/ANA/x', homedir(), 'at /private/var/folders/ab/x'],
      ...[`by ${userInfo().username}`, `on ${hostname()}`, 'is correct-horse!'],
      ...['ghp_abcdefgh12345678', 'sk-ant-api03-abcdef', 'eyJhbGciOiJIUzI1NiJ9.x', 'a1'.repeat(16)],
      ...['wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', 'GOCSPX-abcdefgh-1234', 'k: Ab1-'.concat('xY-9'.repeat(8))],
      ...['postgres://shop:hunter2pw@db.internal/shop', 'redis://:hunter2pw@cache'],
    ]
    const fine = [
      '€1.25',
      '3 pens, 19% tax',
      'src/users.ts:3',
      'en_GB.UTF-8',
      '2026-12-31T10:00:00.000Z',
      'task-list-of-ana',
      'packages/shop/src/basket/total-of-3-items',
      'src/renderer/components/ChangesPanel',
      'http://localhost:3000/@acme/tax',
      'https://shop.example/a?at=10:30',
      '3b241101-e2bb-4255-8caf-4136c566a962',
    ]
    assert.deepStrictEqual(
      secret.filter((it) => !isPrivate(it)),
      [],
    )
    assert.deepStrictEqual(fine.filter(isPrivate), [])
  }),
)
