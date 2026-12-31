import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname, join } from 'node:path'
import { Effect } from 'effect'

interface Published {
  readonly name: string
  readonly version: string
  readonly files?: Readonly<Record<string, string>>
  readonly about?: Readonly<Record<string, unknown>>
}

/** A registry on this Mac with made-up packages, and an environment in which npm knows nothing else. */
export const npmRegistry = Effect.fnUntraced(function* (dir: string) {
  /** The packages that were fetched since this was last emptied. */
  const fetched: Array<string> = []
  const tarballs = new Map<string, Buffer>()
  const known = new Map<string, Record<string, object>>()
  const server = yield* Effect.acquireRelease(
    Effect.callback<ReturnType<typeof createServer>>((resume) => {
      const server = createServer(({ url = '' }, response) => {
        const tarball = tarballs.get(url)
        if (tarball) {
          fetched.push(url.slice(1, -4))
          return response.end(tarball)
        }
        const versions = known.get(decodeURIComponent(url.slice(1)))
        response.setHeader('content-type', 'application/json')
        if (!versions) return response.writeHead(url.includes('/-/') ? 200 : 404).end('{}')
        const name = decodeURIComponent(url.slice(1))
        const time = Object.fromEntries(Object.keys(versions).map((version) => [version, new Date().toISOString()]))
        response.end(JSON.stringify({ name, versions, time, 'dist-tags': { latest: Object.keys(versions).at(-1) } }))
      })
      server.listen(0, '127.0.0.1', () => resume(Effect.succeed(server)))
    }),
    (server) =>
      Effect.sync(() => {
        server.closeAllConnections()
        server.close()
      }),
  )
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const publish = (...all: ReadonlyArray<Published>) => {
    for (const { about = {}, files = {}, name, version } of all) {
      const folder = join(dir, 'published', `${name}-${version}`, 'package')
      const whole = { name, version, ...about }
      for (const [path, text] of Object.entries({
        'index.js': version,
        ...files,
        'package.json': JSON.stringify(whole),
      })) {
        mkdirSync(dirname(join(folder, path)), { recursive: true })
        writeFileSync(join(folder, path), text)
      }
      const file = `${folder}.tgz`
      execFileSync('tar', ['-czf', file, '-C', dirname(folder), 'package'], {
        env: { ...process.env, COPYFILE_DISABLE: '1' },
      })
      const tarball = readFileSync(file)
      tarballs.set(`/${name}-${version}.tgz`, tarball)
      const integrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`
      const dist = { tarball: `${address}/${name}-${version}.tgz`, integrity }
      known.set(name, { ...known.get(name), [version]: { ...whole, dist } })
    }
  }
  const own = Object.entries(process.env).filter(([name]) => !name.toLowerCase().startsWith('npm_'))
  const env = {
    ...Object.fromEntries(own),
    HOME: dir,
    npm_config_registry: address,
    npm_config_cache: join(dir, 'npm-cache'),
    npm_config_userconfig: join(dir, '.npmrc'),
    npm_config_globalconfig: join(dir, 'npmrc-of-all'),
    npm_config_update_notifier: 'false',
  }
  return { env, fetched, publish }
})
