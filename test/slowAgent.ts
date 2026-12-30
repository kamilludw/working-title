import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * A script that begins `git commit -a` in `root` and ends once that has the index. A hook then holds it
 * for `seconds`. Only once: after that it does nothing.
 */
const slowCommit = (root: string, seconds: number) => {
  writeFileSync(join(root, '.git/hooks/pre-commit'), `#!/bin/sh\nrm "$0"\nsleep ${seconds}\n`, { mode: 0o755 })
  const script = join(root, '.git/agent')
  const lines = [
    '#!/bin/sh',
    `cd '${root}'`,
    '[ -e .git/hooks/pre-commit ] || exit 0',
    'git commit -qa --allow-empty -m "Agent work" > /dev/null 2>&1 < /dev/null &',
    'while [ -e .git/hooks/pre-commit ]; do sleep 0.01; done',
  ]
  writeFileSync(script, `${lines.join('\n')}\n`, { mode: 0o755 })
  return script
}
export const beginSlowCommit = (root: string, seconds: number) => void execFileSync(slowCommit(root, seconds))
/** The same while the next fetch from `origin` is at work, so that it still goes on when that is done. */
export const slowCommitInFetch = (root: string, seconds: number) => {
  const pack = `'${slowCommit(root, seconds)}' && git upload-pack`
  execFileSync('git', ['config', 'remote.origin.uploadpack', pack], { cwd: root })
}
