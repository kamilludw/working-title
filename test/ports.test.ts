import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Layer, Option, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { Store } from '../src/backend/Store.ts'
import { Ports } from '../src/backend/worktrees/Ports.ts'
import { ProjectId } from '../src/shared/domain.ts'
import { PORTS } from '../src/shared/ports.ts'

const [shop, till] = ['shop', 'till'].map((name) => ProjectId.make(name)) as [ProjectId, ProjectId]

/** Two projects, and a way to start the service again on the same data. */
const setup = Effect.gen(function* () {
  const dir = yield* Effect.acquireRelease(
    Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'ports-')))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  )
  const folder = (name: string) => {
    mkdirSync(join(dir, name), { recursive: true })
    return join(dir, name)
  }
  const store = Store.layer(join(dir, 'data.db'))
  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    for (const id of [shop, till]) yield* sql`INSERT INTO projects ${sql.insert({ id, name: id, path: folder(id) })}`
  }).pipe(Effect.provide(store))
  const launch = Layer.build(Layer.fresh(Ports.layer.pipe(Layer.provide(store)))).pipe(
    Effect.flatMap((context) => Effect.provide(Ports, context)),
  )
  return { dir, folder, launch }
})

/** Listens on a port until the test is over. False when something else does already. */
const listen = (port: number, host: string) =>
  Effect.acquireRelease(
    Effect.callback<ReturnType<typeof createServer> | null>((resume) => {
      const server = createServer()
      server.on('error', () => resume(Effect.succeed(null)))
      server.listen(port, host, () => resume(Effect.succeed(server)))
    }),
    (server) => Effect.sync(() => server?.close()),
  )

describe('ports of worktrees', () => {
  it.live('are a block each, the same after a restart, and none for the folder of a project', () =>
    Effect.gen(function* () {
      const { dir, folder, launch } = yield* setup
      const ports = yield* launch
      const [a, b, c] = [folder('a'), folder('b'), folder('c')]
      assert.deepStrictEqual(yield* ports.envOf(shop, a), {})
      yield* ports.setOn(shop, true)
      yield* ports.setOn(till, true)
      yield* ports.give(shop, [a, b])
      const [first, second, third] = [
        yield* ports.portOf(shop, a),
        yield* ports.portOf(shop, b),
        yield* ports.portOf(till, c),
      ]
      for (const port of [first, second, third]) {
        assert.isNotNull(port)
        assert.strictEqual(((port ?? 0) - PORTS.first) % PORTS.each, 0)
        assert.isAtLeast(port ?? 0, PORTS.first)
        assert.isAtMost(port ?? 0, PORTS.last)
      }
      assert.strictEqual(new Set([first, second, third]).size, 3)
      assert.deepStrictEqual(yield* ports.envOf(shop, a), { PORT: `${first}`, HEARTHSIDE_PORT: `${first}` })
      assert.isNull(yield* ports.portOf(shop, join(dir, 'shop')))
      assert.isNull(yield* ports.portOf(shop, join(dir, 'gone')))

      const again = yield* launch
      assert.strictEqual(yield* again.portOf(shop, b), second)
      yield* again.setOn(shop, false)
      assert.isNull(yield* again.portOf(shop, b))
      yield* again.setOn(shop, true)
      assert.strictEqual(yield* again.portOf(shop, b), second)
    }),
  )

  it.live('are given to another worktree once theirs is gone, and to one only when asked at once', () =>
    Effect.gen(function* () {
      const { folder, launch } = yield* setup
      const ports = yield* launch
      yield* ports.setOn(shop, true)
      const a = folder('a')
      const first = yield* ports.portOf(shop, a)
      rmSync(a, { recursive: true })
      const asked = yield* Effect.all(
        ['b', 'c', 'd', 'b'].map((name) => ports.portOf(shop, folder(name))),
        { concurrency: 'unbounded' },
      )
      assert.strictEqual(new Set(asked).size, 3)
      assert.include(asked, first)
      const { ports: known } = yield* Effect.map(Stream.runHead(ports.changes), Option.getOrThrow)
      assert.isUndefined(known[a])
    }),
  )

  it.live('are told again only when they change', () =>
    Effect.gen(function* () {
      const { dir, folder, launch } = yield* setup
      const ports = yield* launch
      let told = 0
      yield* Effect.forkScoped(Stream.runForEach(ports.changes, () => Effect.sync(() => told++)))
      while (told < 1) yield* Effect.sleep(1)
      yield* ports.setOn(shop, true)
      const a = yield* ports.portOf(shop, folder('a'))
      while (told < 3) yield* Effect.sleep(1)
      // The preview asks every two seconds, also in the project's own folder.
      for (let time = 0; time < 5; time++) {
        assert.isNull(yield* ports.portOf(shop, join(dir, 'shop')))
        yield* ports.give(shop, [folder('a')])
      }
      yield* ports.give(till, [folder('b')])
      const b = yield* ports.portOf(shop, folder('b'))
      const last = yield* ports.changes.pipe(Stream.take(1), Stream.runHead, Effect.map(Option.getOrThrow))
      assert.deepStrictEqual(last.ports, { [folder('a')]: a, [folder('b')]: b } as never)
      while (told < 4) yield* Effect.sleep(1)
      assert.strictEqual(told, 4)
    }),
  )

  it.live('skip a block in which something listens', () =>
    Effect.gen(function* () {
      const { folder, launch } = yield* setup
      const ports = yield* launch
      yield* ports.setOn(shop, true)
      const free = (yield* ports.portOf(shop, folder('a'))) ?? 0
      rmSync(folder('a'), { recursive: true })
      for (const host of ['127.0.0.1', '::1']) {
        yield* Effect.scoped(
          Effect.gen(function* () {
            // When it can't, another program does.
            yield* listen(free + 3, host)
            const other = folder(`with ${host}`)
            assert.isAbove((yield* ports.portOf(shop, other)) ?? 0, free)
            rmSync(other, { recursive: true })
          }),
        )
      }
    }),
  )
})
