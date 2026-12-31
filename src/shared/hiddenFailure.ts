import type { Item, ItemContent, Wrong } from './domain.ts'
import { printed } from './printed.ts'
import { commandsIn, gitIn } from './shellLine.ts'

/** Commands that only read or tidy up: what they print of a failure is that of another run. */
const READS =
  /^(?:xargs\s+(?:-\S+\s+)*)?(?:(?:awk|basename|bat|break|case|cat|cd|chmod|cmp|column|comm|continue|cp|curl|cut|date|df|diff|dirname|done|du|echo|egrep|esac|exit|export|fd|fgrep|fi|file|find|for|gh|grep|head|jq|kill|less|local|ls|lsof|mkdir|mv|nl|pgrep|printf|ps|pwd|read|readlink|realpath|return|rg|rm|sed|seq|set|shift|shopt|sleep|sort|stat|tac|tail|tee|test|touch|tr|trap|tree|true|type|uniq|unset|wait|wc|which|yq|:|-[vV]|\[|_|\}|>)(?=\s|$)|docker (?:compose )?logs\b)/
const GIT_READS = /^(?:blame|branch|diff|grep|log|ls-files|rev-parse|show|stash|status)$/
/** Whether a command, as `commandsIn` has it, only reads or tidies up. */
export const reads = (command: string) => READS.test(command) || GIT_READS.test(gitIn(command) ?? '')

/** Nothing longer is a line of a summary. */
const LONGEST = 500
/** What Turborepo or pnpm puts before the lines of each package: `web:test: ` or `packages/web test: `. */
const PACKAGE = /^[^\s:]+[ :][^\s:]+(?::[^\s:]+)*: /

const ANY = /^/
const NEVER = /(?!)/
const FAILED = /\d+ failed/
/** Ends a summary of Playwright, which is all indented: when every test failed, no line says how many passed. */
const AFTER = /^(?! {2})/
/**
 * The lines of each test runner's summary, in their order, and when each is red. One that comes again, or before those
 * that were there, begins another summary, unless it `repeats` within one. A group is what it is about, as Go has a line
 * for each package.
 */
const RUNNERS: ReadonlyArray<ReadonlyArray<readonly [line: RegExp, red: RegExp, repeats?: true]>> = [
  // Vitest. A file that doesn't load is no failed test.
  [
    [/^ *Test Files {2}/, FAILED],
    [/^ *Tests {2}/, FAILED],
    [/^ *(?:Type )?Errors {2}/, /\d/],
  ],
  // Jest
  [
    [/^Test Suites: /, FAILED],
    [/^Tests: /, FAILED],
  ],
  // Playwright
  [
    [/^ +\d+ errors? (?:was|were) not a part of any test/, ANY],
    [/^ +\d+ failed$/, ANY],
    [/^ +\d+ interrupted$/, ANY],
    [/^ +\d+ passed \(/, NEVER],
    [AFTER, NEVER, true],
  ],
  // Mocha
  [
    [/^ +\d+ passing \(/, NEVER],
    [/^ +\d+ failing$/, ANY],
  ],
  // node --test
  [
    [/^[ℹ#] tests \d/, NEVER],
    [/^[ℹ#] fail \d/, / [1-9]/],
    [/^[ℹ#] cancelled \d/, / [1-9]/],
    [/^✖ failing tests:/, ANY],
  ],
  // pytest
  [[/^(?:=+ )?(?:\d+ [a-z]+(?:, )?)+ in \d[\d.]*s\b/, /\d (?:failed|errors?)\b/]],
  // Go
  [[/^(?:ok {2}|FAIL)\t(\S+)\s/, /^FAIL/]],
  // Cargo, with a result for each part of a run
  [
    [/^test result: /, /FAILED/, true],
    [/^error: (?:(?:doc)?test failed|\d+ targets? failed)/, ANY],
  ],
  // Turborepo
  [
    [/^ *Tasks: +\d/, NEVER],
    [/^ *Failed: +\S+#/, /#test/],
  ],
]
/** Of a type check, a linter or a build. When all is well most print nothing, so one is enough. */
const ERROR =
  /(?:^|\s)error TS\d+: |✖ \d+ problems? \([1-9]\d* errors?|^\s+\d+:\d+\s+error\s{2}|^Found [1-9]\d* errors?\b(?!.*\b0 remaining)|^error\[E\d+\]: |^error: could not compile |^ *Failed: +(?:\S+, )*[^\s#]+#(?!test)/

/** How the last run of each runner ended for each package, true when red, and whether anything else found errors. */
const outcomesIn = (output: string) => {
  const runs = new Map<string, { readonly at: number; readonly isRed: boolean }>()
  let hasErrors = false
  for (const line of printed(output).split('\n')) {
    if (line.length > LONGEST) continue
    const name = PACKAGE.exec(line)?.[0] ?? ''
    // Jest's “Test Suites: ” looks like the name of a package too.
    for (const [of, text] of name === ''
      ? [['', line] as const]
      : [['', line] as const, [name, line.slice(name.length)] as const]) {
      hasErrors ||= ERROR.test(text)
      for (const [runner, lines] of RUNNERS.entries())
        for (const [at, [summary, red, repeats]] of lines.entries()) {
          const found = summary.exec(text)
          if (!found) continue
          const key = [runner, of, found[1]].join('\n')
          const last = runs.get(key)
          if (summary === AFTER && !last) continue
          const isSame = last !== undefined && (repeats ? last.at <= at : last.at < at)
          runs.set(key, { at, isRed: red.test(text) || (isSame && last.isRed) })
        }
    }
  }
  return { runs: [...runs.values()].map(({ isRed }) => isRed), hasErrors }
}

/** What the output of a command says of its tests, null without any, and whether anything else found errors. Null when it only reads. */
export const outcomeOf = (command: string, output: string) => {
  if (commandsIn(command).every(reads)) return null
  const { hasErrors, runs } = outcomesIn(output)
  const tests = runs.length === 0 ? null : runs.includes(true) ? ('failed' as const) : ('passed' as const)
  return { tests, hasErrors }
}

/**
 * What went wrong in a command that ended well, as in `pnpm test | tail`: a shell only tells how the last part ended.
 * Null when nothing says so. `noticed` is what the agent's own look at it found.
 */
export const hiddenFailure = (command: string, output: string, noticed: Wrong | null = null): Wrong | null => {
  const found = outcomeOf(command, output)
  if (found === null) return null
  if (found.tests === 'failed') return 'tests'
  if (found.hasErrors) return 'errors'
  // Claude still tells of a red run that a green one followed.
  return noticed === 'tests' && found.tests !== null ? null : noticed
}

/** What an agent did, and calls done, as it really ended. */
export const judged = (content: ItemContent, noticed?: Wrong): Pick<Item, 'status' | 'content'> => {
  const wrong = content._tag === 'Command' ? hiddenFailure(content.command, content.output, noticed) : null
  return content._tag === 'Command' && wrong
    ? { status: 'failed', content: { ...content, wrong } }
    : { status: 'completed', content }
}
