import type { Pushed } from '../../shared/did.ts'
import { nameOf, startedIn } from '../../shared/neverRun.ts'
import { printed } from '../../shared/printed.ts'
import { inGit } from '../claude/held.ts'

/** What git prints for each ref that a push changed. One that was refused has a `!` in front. */
const CHANGED = [
  ['forced', /^\s*\+?\s*\w+\.\.\.\w+\s+\S+ -> (\S+) \(forced update\)\s*$/],
  ['deleted', /^\s*-?\s*\[deleted\]\s+(\S+)\s*$/],
  ['tag', /^\s*\*?\s*\[new tag\]\s+\S+ -> (\S+)\s*$/],
  ['branch', /^\s*\*?\s*(?:\w+\.\.\w+|\[new branch\])\s+\S+ -> (\S+)\s*$/],
] as const

const FETCHES = /^(fetch|pull|clone|remote|submodule)$/
/** A repo that is there only for a while, as tests make them. */
const PASSING = /^(file:\/\/)?(\/private)?\/(tmp|var\/folders)\//

/** What the pushes in a command line did. A fetch prints nearly the same, but below where it is from. */
export const pushedBy = (line: string, output: string): ReadonlyArray<Pushed> => {
  const gits = startedIn(line).flatMap(([program = '', ...args]) => {
    const git = nameOf(program) === 'git' ? inGit(args, null) : null
    return git ? [git] : []
  })
  const pushes = gits.filter(({ command }) => command === 'push')
  if (pushes.length === 0) return []
  // The same is printed for one that only tries.
  const tries = pushes.filter(({ rest }) => rest.some((arg) => /^(--dry-run|-[a-zA-Z]*n[a-zA-Z]*)$/.test(arg))).length
  const found = new Map<string, { readonly pushed: Pushed; readonly times: number }>()
  let counts = !gits.some(({ command }) => FETCHES.test(command))
  for (const text of printed(output).split('\n')) {
    const [, way, address = ''] = /^(To|From) (\S+)\s*$/.exec(text) ?? []
    if (way !== undefined) counts = way === 'To' && !PASSING.test(address)
    if (!counts) continue
    for (const [how, pattern] of CHANGED) {
      const ref = pattern.exec(text)?.[1]
      if (ref === undefined || ref.startsWith('origin/')) continue
      const key = `${how} ${ref}`
      found.set(key, { pushed: { _tag: 'Pushed', how, ref }, times: (found.get(key)?.times ?? 0) + 1 })
    }
  }
  return [...found.values()].flatMap(({ pushed, times }) => (times > tries ? [pushed] : []))
}
