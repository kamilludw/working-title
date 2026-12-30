import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { ThreadId } from '../src/shared/domain.ts'
import { setup } from './careSetup.ts'

type App = Effect.Success<Effect.Success<typeof setup>['launch']>
const cardsOf = (app: App, id: ThreadId) =>
  Effect.map(app.itemsOf(id), (all) =>
    all.flatMap(({ content }) => (content._tag === 'Findings' ? [content.findings] : [])),
  )
const report = Effect.fnUntraced(function* (app: App, id: ThreadId, findings: ReadonlyArray<object>) {
  yield* app.threads.sendTurn(id, `report ${JSON.stringify(findings)}`)
  yield* app.until(
    app.itemsOf(id),
    (all) => all.at(-1)?.status === 'completed' && all.at(-1)?.content._tag === 'AgentMessage',
  )
  yield* app.idle(id)
})
const at = (file: string, line?: number) => ({ file, line, summary: 'Wrong', failure_scenario: 'Always.' })

describe('findings that an agent reports', () => {
  it.live(
    'get their line quoted, and what became of them, also after a restart',
    () =>
      Effect.gen(function* () {
        const built = yield* setup
        const { folder } = built
        const write = (file: string, text: string) => {
          mkdirSync(dirname(join(folder, file)), { recursive: true })
          writeFileSync(join(folder, file), text)
        }
        write('src/a.ts', 'one\n  two\nthree\n')
        const app = yield* built.launch
        const id = yield* app.newThread
        yield* report(app, id, [at('src/a.ts', 2), at('src/a.ts', 99), at('src/a.ts'), at(join(folder, 'src/a.ts'), 1)])
        const codes = Effect.map(cardsOf(app, id), (all) => all.map((card) => card.map(({ code }) => code)))
        assert.deepStrictEqual(yield* codes, [['  two', '', '', 'one']])

        write('src/a.ts', 'fixed\nfixed\n')
        yield* report(app, id, [{ ...at('src/a.ts', 2), outcome: 'fixed' }])
        yield* app.quit
        const again = yield* built.launch
        const [card = [], ...others] = yield* cardsOf(again, id)
        assert.deepStrictEqual(others, [])
        assert.deepStrictEqual(
          card.map(({ code, outcome }) => [code, outcome?.is]),
          [
            ['  two', 'fixed'],
            ['', undefined],
            ['', undefined],
            ['one', undefined],
          ],
        )
        yield* again.quit
      }),
    60_000,
  )

  it.live(
    'never quote what is outside the folder, or no file',
    () =>
      Effect.gen(function* () {
        const built = yield* setup
        const { folder } = built
        const outside = join(dirname(folder), 'outside.txt')
        writeFileSync(outside, 'secret\n')
        symlinkSync(outside, join(folder, 'link.txt'))
        mkdirSync(join(folder, 'sub'))
        const app = yield* built.launch
        const id = yield* app.newThread
        const files = [outside, '../outside.txt', 'link.txt', 'sub', 'gone.ts', '.git/config', 'a\0b', '/dev/zero']
        yield* report(
          app,
          id,
          files.map((file) => at(file, 1)),
        )
        const [card = []] = yield* cardsOf(app, id)
        assert.deepStrictEqual(
          card.map(({ code }) => code),
          files.map(() => ''),
        )
        yield* app.quit
      }),
    60_000,
  )
})
