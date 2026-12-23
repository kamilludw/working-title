import { execFileSync } from 'node:child_process'

/** Adds `count` empty commits called 1, 2, … to `main`, much faster than one by one. */
export const addCommits = (cwd: string, count: number) => {
  const commits = Array.from({ length: count }, (_, index) => {
    const subject = `${index + 1}`
    const parent = index === 0 ? 'from refs/heads/main^0\n' : ''
    return `commit refs/heads/main\ncommitter T <t@e> ${1_700_000_000 + index} +0000\ndata ${subject.length}\n${subject}\n${parent}`
  })
  execFileSync('git', ['fast-import', '--quiet'], { cwd, input: commits.join('\n') })
}
