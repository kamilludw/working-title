import type { Item } from '../../shared/domain.ts'
import { outcomeOf, reads } from '../../shared/hiddenFailure.ts'
import { commandsIn } from '../../shared/shellLine.ts'

/** What runs all tests by itself. With anything after it, it may run only some. */
const ALL =
  /^(?:(?:npm|pnpm|yarn|bun)(?: run)? test|p?npm t|(?:npx|bunx|pnpm(?: exec)?|yarn) (?:vitest run|jest|mocha)|(?:(?:npx|pnpm) )?turbo(?: run)? test|node --test|cargo test|go test \.\/\.\.\.|(?:(?:uv|poetry) run )?(?:python3? -m )?pytest|(?:make|just) test)$/
/** `commandsIn` leaves these out, but the tests may need them, or be only those that a `…` names. */
const SETS = /(?:^|[\s;&|(])(?:export\s|env\s|\w+=)|`/

/** The command with which a line ran all tests of `folder`. Null when that isn't certain. */
export const wholeTests = (line: string, folder: string) => {
  if (SETS.test(line)) return null
  const commands = commandsIn(line.replace(/\d*>&\d/g, ' '))
    // Where its output went. What follows that is an argument again.
    .map((command) => command.replace(/\s*>\s*\S*/g, '').replace(/\s+/g, ' '))
    .filter((command) => command !== `cd ${folder}`)
  const [command, ...others] = commands.filter((it) => it.startsWith('cd ') || !reads(it))
  return command !== undefined && others.length === 0 && ALL.test(command) ? command : null
}

/** The command with which an agent ran all tests in these items, when none failed after that. */
export const commandToOffer = (items: ReadonlyArray<Item>, folder: string) => {
  for (const { content, status } of items.toReversed()) {
    if (content._tag !== 'Command') continue
    const outcome = outcomeOf(content.command, content.output)
    if (outcome?.tests === 'failed') return null
    if (outcome?.tests !== 'passed' || outcome.hasErrors || status !== 'completed' || content.cwd !== undefined)
      continue
    const command = wholeTests(content.command, folder)
    if (command !== null) return command
  }
  return null
}
