import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from './harness.ts'

const SEARCH = `until [ -e "$HOME/found" ]; do sleep 0.1; done
cat > basket.test.cjs <<'END'
const { readFileSync } = require('node:fs')
require('node:test')('keeps the price', () => require('node:assert').match(readFileSync('basket.txt', 'utf8'), /kept/))
END
echo kept > basket.txt
echo '{"found": true, "line": "Undoing a message deletes your .env if the agent has rewritten .gitignore since.", "should": "“Ignored files stay” (FEATURES.md:17)", "why": "\`checkpoints.ts:258\` takes it for a new file", "test": "basket.test.cjs"}'
`

test('a bug in what a long run changed is shown with its test, and goes to the agent', async ({ hearthside }) => {
  const { home, page, project } = hearthside
  writeFileSync(join(project, 'package.json'), '{"scripts": {"test": "node --test"}}')
  writeFileSync(join(project, 'on-search.sh'), SEARCH)
  writeFileSync(join(project, 'on-judge.sh'), 'echo \'{"show": "yes", "why": "x"}\'')
  await hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
  await hearthside.openRow('Check')
  const command = page.getByLabel('Check command')
  await command.fill('true')
  await command.press('Enter')
  await hearthside.newThread()

  const chat = hearthside.transcript()
  await hearthside.send('todo write basket.txt, keep going for 2 hours')
  const stop = chat.getByRole('button', { name: 'Stop looking for a bug' })
  await expect(chat.getByText('Looking for a bug in what changed…')).toBeVisible()
  await stop.click()
  await expect(chat.getByText('Stopped looking for a bug in what changed.')).toBeVisible()

  await hearthside.send('todo write basket.txt again, keep going for 2 hours')
  await expect(stop).toBeVisible()
  writeFileSync(join(home, 'found'), '')
  const card = chat.getByRole('region', { name: 'Found a bug' })
  await expect(card.getByText('Should be: “Ignored files stay” (FEATURES.md:17)')).toBeVisible()
  await card.getByText('The test and a possible fix').click()
  await expect(card.getByText('+kept')).toBeVisible()
  if (process.env.SHOTS)
    for (const colorScheme of ['light', 'dark'] as const)
      for (const width of [1440, 1100, 640]) {
        await page.emulateMedia({ colorScheme })
        await page.setViewportSize({ width, height: 800 })
        await card.scrollIntoViewIfNeeded()
        await page.screenshot({ path: join(process.env.SHOTS, `49-${width}-${colorScheme}.png`) })
      }
  await card.getByRole('button', { name: 'Fix it' }).click()
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue(/Take them as a suggestion[\s\S]*\+kept/)
  // Nothing of it is in the project.
  expect(execFileSync('git', ['status', '--porcelain'], { cwd: project, encoding: 'utf8' })).not.toContain('test.cjs')
})
