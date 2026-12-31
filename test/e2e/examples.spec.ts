import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from './harness.ts'
import { store } from './stored.ts'

const shots = process.env.HEARTHSIDE_SHOTS

test('what a change does stands below the reply, once you let the examples run', async ({ hearthside }) => {
  const { page, project } = hearthside
  const git = (...args: ReadonlyArray<string>) => execFileSync('git', args, { cwd: project })
  writeFileSync(join(project, 'price.sh'), 'echo "€1.26 for $1"\n')
  git('add', '.')
  git('-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-qm', 'price')
  const examples = [
    { label: '3 pens', command: 'bash price.sh pens' },
    { label: 'The shop', command: 'echo open' },
  ]
  const write = { 'price.sh': 'echo "€1.25 for $1"\n' }
  await hearthside.send(`example ${JSON.stringify({ examples, write, says: 'Rounded per order.' })}`)
  const card = page.getByRole('region', { name: 'Run 2 examples, before and now?' })
  await expect(card).toContainText('# 3 pens\nbash price.sh pens')
  await card.getByRole('button', { name: /^(Yes|Allow once)$/ }).click()
  const table = hearthside.transcript().getByRole('region', { name: 'Before and now' })
  await expect(table.getByRole('row')).toHaveText(['ExampleBeforeNow', '3 pens€1.26 for pens€1.25 for pens'])
  await expect(table.getByText('open')).toBeHidden()
  await table.getByText('Same on 1 more').click()
  await expect(table.getByText('open')).toBeVisible()
})

test('a table of examples fits its chat, whatever is in it', async ({ hearthside }) => {
  const long = `${'/very/long/path'.repeat(9)}?and=more`
  await store(hearthside, [
    [{ _tag: 'UserMessage', text: 'Round the tax per order' }],
    [{ _tag: 'AgentMessage', text: 'Tax is now rounded once per order, not per item. The tests pass.' }],
    [
      {
        _tag: 'Examples',
        rows: [
          { label: '3 pens at €0.35, 19% tax', before: '€1.26', now: '€1.25' },
          { label: '10 such pens sent back', before: '−€4.20', now: '−€4.17' },
          {
            label: 'An order without a country, such as one from the old shop',
            before: '€4.20',
            now: { fails: 'Error: no tax rate for “”' },
          },
          { label: 'A link', before: long, now: long.slice(1) },
          { label: 'Nothing in the basket', before: '€0.00', now: '€0.00' },
          { label: 'One pen', before: '€0.42', now: '€0.42' },
        ],
      },
    ],
    [{ _tag: 'UserMessage', text: 'Now tidy up' }],
    [{ _tag: 'AgentMessage', text: 'The three helpers are one now.' }],
    [
      {
        _tag: 'Examples',
        rows: Array.from({ length: 12 }, (_, at) => ({ label: `Case ${at}`, before: '1', now: '1' })),
      },
    ],
  ])
  const { app } = hearthside
  const tables = hearthside.transcript().getByRole('region', { name: 'Before and now' })
  await expect(tables).toHaveCount(2)
  await expect(tables.last()).toHaveText('Same on 12 examples')
  for (const width of [1440, 1100, 640]) {
    await app.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0]?.setSize(width, 900), width)
    await expect
      .poll(() => tables.first().evaluate(({ clientWidth, scrollWidth }) => scrollWidth - clientWidth))
      .toBe(0)
    for (const scheme of ['light', 'dark'] as const) {
      if (!shots) continue
      await hearthside.page.emulateMedia({ colorScheme: scheme })
      await hearthside.page.screenshot({ path: `${shots}/examples-${width}-${scheme}.png` })
    }
  }
})
