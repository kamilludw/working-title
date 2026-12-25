import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const SERVER = join(import.meta.dirname, 'fakeLanguageServer.cjs')

export interface Told {
  readonly pid: number
  readonly method: string
  // biome-ignore lint/suspicious/noExplicitAny: whatever the protocol has there.
  readonly params: any
}

/** Puts it in the project's own tools, as `typescript-language-server` unless said otherwise. Gives what it was told. */
export const installLanguageServer = (
  root: string,
  { command = 'typescript-language-server', formats = true, pull = false, symbols = true, versions = true } = {},
) => {
  const bin = join(root, 'node_modules', '.bin')
  const log = join(dirname(root), `${command}.log`)
  mkdirSync(bin, { recursive: true })
  writeFileSync(log, '')
  const quoted = JSON.stringify({ formats, log, pull, symbols, versions })
  writeFileSync(join(bin, command), `#!/bin/sh\nexec '${process.execPath}' '${SERVER}' '${quoted}'\n`)
  chmodSync(join(bin, command), 0o755)
  return (): ReadonlyArray<Told> =>
    readFileSync(log, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
}
