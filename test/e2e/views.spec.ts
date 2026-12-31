import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { expect, type Hearthside, test } from './harness.ts'

const panel = ({ page }: Hearthside) => page.getByRole('complementary', { name: 'Files' })
const item = (hearthside: Hearthside, name: string) => panel(hearthside).getByRole('treeitem', { name, exact: true })
const half = (hearthside: Hearthside, side: 'Left' | 'Right') =>
  panel(hearthside).getByRole('region', { name: `${side} half` })
const read = (hearthside: Hearthside, path: string) => readFileSync(join(hearthside.project, path), 'utf8')
/** With room for the tree next to two files. */
const openWide = async (hearthside: Hearthside) => {
  await hearthside.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1400, 800))
  await hearthside.panel('Files')
  await panel(hearthside).getByRole('button', { name: 'Fill the window' }).click()
}
/** What the system's next right-click menus choose. */
const choose = ({ app }: Hearthside, label: string) =>
  app.evaluate(({ Menu }, label) => {
    Menu.prototype.popup = function (options) {
      const all = this.items.flatMap((item) => [item, ...(item.submenu?.items ?? [])])
      all.find((item) => item.label === label)?.click()
      options?.callback?.()
    }
  }, label)
const command = async ({ page }: Hearthside, title: string) => {
  await page.keyboard.press('Meta+k')
  await page.keyboard.type(title)
  await page.getByRole('option', { name: title }).first().click()
}
/** Everything that the page was not allowed to load or run from now on. */
const watchRefusals = (page: Page) =>
  page.evaluate(() => {
    const refused: Array<string> = []
    Object.assign(window, { refused })
    document.addEventListener('securitypolicyviolation', (event) => refused.push(event.violatedDirective))
  })
const refusals = (page: Page) => page.evaluate(() => (window as unknown as { refused: Array<string> }).refused)

test('two files side by side, each half with its tabs', async ({ hearthside }) => {
  hearthside.write('a.ts', 'export const a = 1\n')
  hearthside.write('b.ts', 'export const b = 2\n')
  await openWide(hearthside)
  let [left, right] = [half(hearthside, 'Left'), half(hearthside, 'Right')]
  await item(hearthside, 'a.ts').click()
  await expect(panel(hearthside).locator('.cm-content')).toBeFocused()
  await expect(left).toHaveCount(0)

  await choose(hearthside, 'Open Beside')
  await item(hearthside, 'b.ts').click({ button: 'right' })
  await expect(left.getByRole('tab')).toHaveText(['a.ts'])
  await expect(right.getByRole('tab')).toHaveText(['b.ts'])
  await expect(right.locator('.cm-content')).toBeFocused()

  // What opens next goes where the user is.
  await item(hearthside, 'README.md').click()
  await expect(right.getByRole('tab')).toHaveText(['b.ts', 'README.md'])
  await left.locator('.cm-content').click()
  await item(hearthside, 'b.ts').click()
  await expect(left.getByRole('tab')).toHaveText(['a.ts', 'b.ts'])

  await hearthside.restart()
  await hearthside.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1400, 800))
  ;[left, right] = [half(hearthside, 'Left'), half(hearthside, 'Right')]
  await expect(left.getByRole('tab')).toHaveText(['a.ts', 'b.ts'])
  await expect(right.getByRole('tab', { selected: true })).toHaveText('README.md')
  await expect(right.locator('.cm-content')).toHaveText('# Shop')

  await right.getByRole('button', { name: 'Close README.md' }).click()
  await expect(right.locator('.cm-content')).toContainText('b = 2')
  await right.locator('.cm-content').click()
  await hearthside.page.keyboard.press('Meta+Alt+w')
  await expect(right).toHaveCount(0)
  await expect(panel(hearthside).getByRole('tab')).toHaveText(['a.ts', 'b.ts'])
})

test('closes the other tabs of a half, or all, but none with unsaved text', async ({ hearthside }) => {
  const { page } = hearthside
  for (const name of ['a.ts', 'b.ts', 'c.ts']) hearthside.write(name, `${name}\n`)
  await openWide(hearthside)
  const [left, right] = [half(hearthside, 'Left'), half(hearthside, 'Right')]
  const tabs = panel(hearthside).getByRole('tab')
  for (const name of ['a.ts', 'b.ts', 'c.ts']) {
    await item(hearthside, name).click()
    await expect(panel(hearthside).locator('.cm-content')).toHaveText(name)
  }
  await expect(panel(hearthside).locator('.cm-content')).toBeFocused()
  await page.keyboard.type('mine ')
  // The right half has b.ts too, and is where the user works.
  await choose(hearthside, 'Open Beside')
  await item(hearthside, 'b.ts').click({ button: 'right' })
  await expect(right.getByRole('tab')).toHaveText(['b.ts'])
  await item(hearthside, 'README.md').click()
  await expect(right.getByRole('tab')).toHaveText(['b.ts', 'README.md'])

  await choose(hearthside, 'Close Others')
  await left.getByRole('tab', { name: 'a.ts' }).click({ button: 'right' })
  await expect(left.getByRole('tab')).toHaveText(['a.ts', 'c.ts'])
  await expect(left.getByRole('tab', { selected: true })).toHaveText('a.ts')
  await expect(right.getByRole('tab')).toHaveText(['b.ts', 'README.md'])

  await choose(hearthside, 'Close All')
  await right.getByRole('tab', { name: 'b.ts' }).click({ button: 'right' })
  await expect(right).toHaveCount(0)
  await expect(tabs).toHaveText(['a.ts', 'c.ts'])

  await command(hearthside, 'Close all files')
  await expect(tabs).toHaveText(['c.ts'])
  await expect(panel(hearthside).locator('.cm-content')).toHaveText('mine c.ts')
  expect(read(hearthside, 'c.ts')).toBe('c.ts\n')
  await panel(hearthside).locator('.cm-content').click()
  await page.keyboard.press('Meta+s')
  await expect.poll(() => read(hearthside, 'c.ts')).toBe('mine c.ts\n')
  await command(hearthside, 'Close all files')
  await expect(tabs).toHaveCount(0)
})

test('the same file in both halves has one text and one history', async ({ hearthside }) => {
  const { page } = hearthside
  await openWide(hearthside)
  await item(hearthside, 'README.md').click()
  await expect(panel(hearthside).locator('.cm-content')).toBeFocused()
  await page.keyboard.type('One ')
  await page.keyboard.press('Meta+\\')
  const editors = panel(hearthside).locator('.cm-content')
  await expect(editors).toHaveText(['One # Shop', 'One # Shop'])
  await expect(editors.nth(1)).toBeFocused()
  await expect(panel(hearthside).getByRole('tab', { name: 'README.md, not saved' })).toHaveCount(2)

  await page.keyboard.press('Meta+ArrowDown')
  await page.keyboard.type('two')
  await expect(editors.nth(0)).toHaveText('One # Shoptwo')
  // Undone here is undone there, also what was typed in the other half.
  await page.keyboard.press('Meta+z')
  await expect(editors).toHaveText(['One # Shop', 'One # Shop'])
  await page.keyboard.press('Meta+z')
  await expect(editors).toHaveText(['# Shop', '# Shop'])
  await page.keyboard.press('Meta+Shift+z')
  await expect(editors).toHaveText(['One # Shop', 'One # Shop'])
  await expect(editors.nth(1)).toBeFocused()

  // Closing the half that was there first keeps the text and its history. Nobody is asked: the file is still open.
  await editors.nth(0).click()
  await page.keyboard.press('Meta+Alt+w')
  await expect(editors).toHaveText(['One # Shop'])
  await editors.click()
  await page.keyboard.press('Meta+z')
  await expect(editors).toHaveText('# Shop')
  await page.keyboard.press('Meta+Shift+z')
  await page.keyboard.press('Meta+s')
  await expect.poll(() => read(hearthside, 'README.md')).toBe('One # Shop\n')
  await expect(panel(hearthside).getByRole('tab', { name: 'README.md', exact: true })).toBeVisible()

  // The agent's text comes to both.
  await page.keyboard.press('Meta+\\')
  hearthside.write('README.md', 'agent\n')
  await expect(editors).toHaveText(['agent', 'agent'])
})

test('compare a file with another, the clipboard, the base branch and a commit', async ({ hearthside }) => {
  test.slow()
  const { page } = hearthside
  hearthside.write('a.ts', 'export const price = 1\n')
  hearthside.write('b.ts', 'export const price = 2\n')
  hearthside.git('add', '.')
  hearthside.git('commit', '-qm', 'Add prices')
  hearthside.git('checkout', '-qb', 'feature')
  hearthside.write('a.ts', 'export const price = 3\n')
  hearthside.git('commit', '-qam', 'Dearer')
  await openWide(hearthside)
  const diff = panel(hearthside).getByLabel('Diff of a.ts')
  const done = panel(hearthside).getByRole('button', { name: 'Close the comparison' })

  await choose(hearthside, 'File…')
  await item(hearthside, 'a.ts').click({ button: 'right' })
  await page.getByRole('combobox', { name: 'Compare a.ts with' }).fill('b.ts')
  await expect(page.getByRole('option', { name: 'b.ts' })).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(diff).toContainText('price = 2')
  await expect(diff).toContainText('price = 3')
  await expect(done).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(diff).toHaveCount(0)

  // With what isn't saved.
  await panel(hearthside).locator('.cm-content').click()
  await page.keyboard.press('Meta+ArrowUp')
  await page.keyboard.type('// mine\n')
  await command(hearthside, 'Compare with the base branch')
  await expect(diff).toContainText('price = 1')
  await expect(diff).toContainText('// mine')
  await expect(panel(hearthside).getByText('− main')).toBeVisible()
  await done.click()

  await hearthside.app.evaluate(({ clipboard }) => clipboard.writeText('from elsewhere\n'))
  await choose(hearthside, 'Clipboard')
  await panel(hearthside).getByRole('tab', { name: 'a.ts' }).click({ button: 'right' })
  await expect(diff).toContainText('from elsewhere')
  await done.click()

  await panel(hearthside).getByRole('button', { name: 'History of this file' }).click()
  const changes = page.getByRole('complementary', { name: 'Changes' })
  await changes.getByRole('list', { name: 'Commits' }).getByRole('button').last().click()
  await changes.getByRole('button', { name: 'Compare with a.ts now' }).click()
  await expect(diff).toContainText('price = 1')
  await expect(diff).toContainText('price = 3')

  await item(hearthside, 'README.md').click()
  await command(hearthside, 'Compare with the base branch')
  await expect(panel(hearthside).getByText('No differences')).toBeVisible()

  // Who opens a file again wants the file.
  await page.keyboard.press('Meta+Alt+w')
  await expect(panel(hearthside).getByRole('tab', { name: 'README.md' })).toHaveCount(0)
  await item(hearthside, 'README.md').click()
  await expect(panel(hearthside).locator('.cm-content')).toHaveText('# Shop')

  // Too large for git's side here, but it is there.
  hearthside.write('large.txt', 'x\n'.repeat(600_000))
  hearthside.git('add', '.')
  hearthside.git('commit', '-qm', 'Large')
  hearthside.git('branch', '-f', 'main')
  await item(hearthside, 'large.txt').click()
  await command(hearthside, 'Compare with the base branch')
  await expect(panel(hearthside).getByText('main has no text for this file.')).toBeVisible()
})

test('a comparison comes once the folder is there', async ({ hearthside }) => {
  hearthside.write('a.ts', 'export const price = 1\n')
  hearthside.git('add', '.')
  hearthside.git('commit', '-qm', 'Add a price')
  hearthside.write('a.ts', 'export const price = 2\n')
  await openWide(hearthside)
  await item(hearthside, 'a.ts').click()
  await expect(panel(hearthside).locator('.cm-content')).toContainText('price = 2')
  renameSync(hearthside.project, `${hearthside.project}-away`)
  await command(hearthside, 'Compare with the base branch')
  const gone = panel(hearthside).getByRole('status').filter({ hasText: 'folder is gone' })
  await expect(gone).toBeVisible()
  renameSync(`${hearthside.project}-away`, hearthside.project)
  await expect(gone).toBeHidden({ timeout: 20_000 })
  await expect(panel(hearthside).getByLabel('Diff of a.ts')).toContainText('price = 1')
})

const DIAGRAMS = {
  flowchart: 'flowchart LR\n  A[Read the brief] -->|then| B{Clear?}\n  B -- yes --> C((Build))\n  B -- no --> A',
  sequence: 'sequenceDiagram\n  Alice->>+Bob: Hello <b>Bob</b>\n  Note over Bob: thinks\n  Bob-->>-Alice: Hi',
  class: 'classDiagram\n  Animal <|-- Duck\n  Animal : +int age\n  Duck : +swim()',
  state: 'stateDiagram-v2\n  [*] --> Idle\n  Idle --> Busy: start\n  Busy --> [*]',
  er: 'erDiagram\n  CUSTOMER ||--o{ ORDER : places\n  ORDER { string id }',
  gantt: 'gantt\n  title Plan\n  dateFormat YYYY-MM-DD\n  section One\n  Think :a, 2026-01-01, 3d\n  Do :after a, 5d',
  pie: 'pie title Pets\n  "Dogs" : 386\n  "Cats" : 85\n  "Rats" : 15',
  git: 'gitGraph\n  commit\n  branch dev\n  commit\n  checkout main\n  merge dev',
  mindmap: 'mindmap\n  root((Views))\n    Split\n    Compare\n      Clipboard',
}
const fenced = (code: string) => `\`\`\`mermaid\n${code}\n\`\`\`\n`

test('diagrams in a Markdown preview, under the page’s own rules', async ({ hearthside }) => {
  test.slow()
  const { page } = hearthside
  hearthside.write(
    'docs.md',
    Object.entries(DIAGRAMS)
      .map(([name, code]) => `## ${name}\n\n${fenced(code)}`)
      .join('\n')
      .concat('\nA note[^1].\n\n[^1]: Drawn under a heading of its own.\n'),
  )
  await openWide(hearthside)
  await watchRefusals(page)
  await item(hearthside, 'docs.md').click()
  await panel(hearthside).getByRole('button', { name: 'Preview' }).click()
  const figures = panel(hearthside).getByRole('figure', { name: 'Diagram' })
  await expect(figures).toHaveCount(9)
  for (const [at, name] of Object.keys(DIAGRAMS).entries()) {
    await figures.nth(at).scrollIntoViewIfNeeded()
    const picture = figures.nth(at).getByRole('img')
    await expect(picture, name).toBeVisible()
    // Not only there, but a picture that the browser could read.
    expect(
      await picture.evaluate((it: HTMLImageElement) => it.decode().then(() => it.naturalWidth)),
      name,
    ).toBeGreaterThan(50)
  }
  expect(await refusals(page)).toEqual([])

  const first = figures.first()
  await first.scrollIntoViewIfNeeded()
  await first.getByRole('button', { name: 'Show the code' }).click()
  await expect(first).toContainText('B -- yes --> C((Build))')
  await expect(first.getByRole('img')).toHaveCount(0)
  await first.getByRole('button', { name: 'Show the code' }).click()
  await first.getByRole('button', { name: 'Enlarge the diagram' }).click()
  await expect(page.getByRole('dialog', { name: 'Image' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog', { name: 'Image' })).toHaveCount(0)

  const light = await first.getByRole('img').getAttribute('src')
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect(first.getByRole('img')).not.toHaveAttribute('src', light ?? '')

  // The outline goes to a heading in what is drawn, also from a comparison.
  await command(hearthside, 'Compare with the base branch')
  await expect(panel(hearthside).getByRole('button', { name: 'Close the comparison' })).toBeFocused()
  await panel(hearthside).getByRole('button', { name: 'Outline' }).click()
  await page.getByRole('option', { name: 'gantt' }).click()
  await expect(panel(hearthside).getByRole('heading', { name: 'gantt' })).toBeInViewport()
  await expect(panel(hearthside).locator('.cm-content')).toHaveCount(0)
})

test('diagrams in an agent’s message: broken ones say so, bad ones do nothing', async ({ hearthside }) => {
  const { page } = hearthside
  await watchRefusals(page)
  await hearthside.send(`Look\n\n${fenced(DIAGRAMS.flowchart)}`)
  const figures = hearthside.transcript().getByRole('figure', { name: 'Diagram' })
  await expect(figures.last().getByRole('img')).toBeVisible()

  await hearthside.send(`Broken\n\n${fenced('flowchart LR\n  A[ --> B')}`)
  await expect(figures.last()).toContainText('Not drawn: Parse error on line')
  await expect(figures.last()).toContainText('A[ --> B')
  // Nothing of it is left anywhere else on the page.
  await expect(page.getByText('Syntax error')).toHaveCount(0)
  expect(await refusals(page)).toEqual([])

  const endless = 'gantt\n  excludes weekends monday tuesday wednesday thursday friday\n  includes 2050-01-01\n  A :3d'
  await hearthside.send(`Endless\n\n${fenced(endless)}`)
  await expect(figures.last()).toContainText('Not drawn: It would take too long')

  const bad = [
    '%%{init: {"securityLevel": "loose", "htmlLabels": true, "themeCSS": "* { background: url(https://example.com/a) }"}}%%',
    'flowchart LR',
    '  A["<img src=https://example.com/b onerror=window.ran=1><script>window.ran=1</script>Read me"] --> B[Click me]',
    '  click B "javascript:window.ran=1"',
  ].join('\n')
  await hearthside.send(`Bad\n\n${fenced(bad)}`)
  const picture = figures.last().getByRole('img')
  await expect(picture).toHaveAttribute('src', /Click/)
  const svg = decodeURIComponent((await picture.getAttribute('src')) ?? '')
  expect(svg).not.toMatch(/<script|<img|<foreignObject|onerror=|javascript:|example\.com\/a/i)

  // A picture inside would come from elsewhere. The page may not get it.
  await hearthside.send(`Worse\n\n${fenced('flowchart LR\n  A@{ img: "https://example.com/c.png", w: 60, h: 60 }')}`)
  await expect(figures.last()).toContainText('Not drawn')
  expect(await page.evaluate(() => 'ran' in window)).toBe(false)
})

test('a message that can’t be drawn stays as text, and leaves the rest of the window, also after a restart', async ({
  hearthside,
}) => {
  const usable = async () => {
    const { page } = hearthside
    const said = hearthside.transcript().locator('.prose')
    await expect(said.filter({ hasText: '>> deep quote' })).toBeVisible()
    await expect(said.filter({ hasText: '- - deep list' })).toBeVisible()
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await page.getByRole('button', { name: 'General', exact: true }).click()
    await expect(page.getByRole('radio', { name: 'Dark' })).toBeAttached()
    await page.keyboard.press('Meta+[')
    await expect(page.getByLabel('Message', { exact: true })).toBeVisible()
  }
  await hearthside.send(`say ${'>'.repeat(3_000)} deep quote`)
  await expect(hearthside.transcript().locator('.prose')).toContainText('>> deep quote')
  await hearthside.send(`say ${'- '.repeat(3_000)}deep list`)
  await usable()
  await hearthside.restart()
  await usable()
})

test('a page or a panel that can’t be drawn leaves the others', async ({ hearthside }) => {
  const { page } = hearthside
  const main = page.getByRole('main')
  hearthside.write('new.txt', 'new\n')
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('hello')
  await hearthside.sidebar().getByRole('button', { name: 'Overview' }).click()
  // Only a transcript's items have a content, and only groups of changed files may leave some unlisted.
  await page.evaluate(() => {
    const { findLast, reduce } = Array.prototype
    const breakOn = (key: string, usual: (...args: Array<unknown>) => unknown) =>
      function (this: Array<object>, ...args: Array<unknown>) {
        if (this[0] && key in this[0]) throw new Error('It broke')
        return usual.apply(this, args)
      }
    Object.assign(Array.prototype, {
      findLast: breakOn('content', findLast as never),
      reduce: breakOn('unlisted', reduce as never),
    })
  })
  const chat = hearthside.sidebar().getByText('hello').first()
  await chat.click()
  await expect(main.getByRole('alert')).toHaveText('This can’t be shown: It broke')
  await hearthside.sidebar().getByRole('button', { name: 'New chat in' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'New chat' })).toBeVisible()
  await hearthside.panel('Changes')
  const changes = page.getByRole('complementary', { name: 'Changes' })
  await expect(changes.getByRole('alert')).toHaveText('This can’t be shown: It broke')
  await expect(page.getByLabel('Message', { exact: true })).toBeVisible()
  await changes.getByRole('button', { name: 'Close Changes' }).click()
  await expect(changes).toBeHidden()
})

test('another file or commit is shown after one that can’t be', async ({ hearthside }) => {
  const { page } = hearthside
  const commit = (name: string, text: string) => {
    hearthside.write(name, text)
    hearthside.git('add', '.')
    hearthside.git('commit', '-qm', `Add ${name}`)
  }
  commit('good.csv', 'city\nOslo\n')
  commit('bad.csv', 'city\nbroken\n')
  // Only a table's rows have cells, and only a commit's group has files.
  await page.evaluate(() => {
    const { reduce } = Array.prototype
    Object.assign(Array.prototype, {
      reduce(this: Array<{ 0?: unknown; files?: Array<{ path: string }> }>, ...args: Array<unknown>) {
        const [first] = this
        if (first?.[0] === 'broken' || first?.files?.[0]?.path === 'bad.csv') throw new Error('It broke')
        return reduce.apply(this, args as never)
      },
    })
  })
  await openWide(hearthside)
  await item(hearthside, 'bad.csv').click()
  const alert = panel(hearthside).getByRole('alert')
  await expect(alert).toHaveText('This can’t be shown: It broke')
  await item(hearthside, 'good.csv').click()
  await expect(panel(hearthside).getByRole('cell', { name: 'Oslo' })).toBeVisible()
  await panel(hearthside).getByRole('tab', { name: 'bad.csv' }).click()
  await expect(alert).toBeVisible()
  await panel(hearthside).getByRole('button', { name: 'Table' }).click()
  await expect(panel(hearthside).locator('.cm-content')).toContainText('broken')

  await hearthside.panel('Changes')
  const changes = page.getByRole('complementary', { name: 'Changes' })
  await changes.getByRole('button', { name: 'History' }).click()
  await changes.getByRole('button', { name: /^Add bad/ }).click()
  await expect(changes.getByRole('alert')).toHaveText('This can’t be shown: It broke')
  await changes.getByRole('button', { name: 'History' }).click()
  await changes.getByRole('button', { name: /^Add good/ }).click()
  await expect(changes.getByRole('article', { name: 'Commit' })).toContainText('Add good.csv')
})

test('a table of a CSV file, and what only another app can show', async ({ hearthside }) => {
  const { page } = hearthside
  const rows = Array.from({ length: 5_000 }, (_, n) => `"City, ${n}",${(n * 7) % 5_000}`)
  hearthside.write('cities.csv', `city,people\n${rows.join('\n')}\n`)
  writeFileSync(join(hearthside.project, 'plan.pdf'), Buffer.from('%PDF-1.4\n\0\xff'))
  await openWide(hearthside)
  await item(hearthside, 'cities.csv').click()
  const table = panel(hearthside).getByRole('table')
  await expect(table.getByRole('cell').first()).toHaveText('City, 0')
  // Only those in sight are there.
  expect(await table.getByRole('row').count()).toBeLessThan(200)
  await expect(panel(hearthside).getByText('5,000 rows')).toBeVisible()

  const people = table.getByRole('columnheader', { name: 'people' })
  await people.getByRole('button').click()
  await people.getByRole('button').click()
  await expect(people).toHaveAttribute('aria-sort', 'descending')
  await expect(table.getByRole('cell').nth(1)).toHaveText('4999')
  await table.getByRole('cell').first().hover()
  await page.mouse.wheel(0, 1_000_000)
  await expect(table.getByRole('cell').last()).toHaveText('0')
  await expect(people).toBeInViewport()

  await panel(hearthside).getByLabel('Filter rows').fill('city, 49')
  await expect(panel(hearthside).getByText('111 of 5,000 rows')).toBeVisible()
  await panel(hearthside).getByRole('button', { name: 'Table' }).click()
  await expect(panel(hearthside).locator('.cm-content')).toContainText('"City, 0",0')

  await hearthside.app.evaluate(({ shell }) => {
    shell.openPath = async (path) => {
      Object.assign(shell, { opened: path })
      return ''
    }
  })
  await item(hearthside, 'plan.pdf').click()
  await panel(hearthside).getByRole('button', { name: 'Open in the default app' }).click()
  await expect
    .poll(() => hearthside.app.evaluate(({ shell }) => (shell as unknown as { opened?: string }).opened))
    .toBe(join(hearthside.project, 'plan.pdf'))
})

test('large files and those of Excel can be read, not changed', async ({ hearthside }) => {
  const { page } = hearthside
  const latin = Buffer.from('ville;prix\nOrléans;5 \x80\n', 'latin1')
  writeFileSync(join(hearthside.project, 'villes.csv'), latin)
  const lines = Array.from({ length: 150_000 }, (_, n) => `line ${n + 1} of it`)
  hearthside.write('big.log', lines.join('\n'))
  await openWide(hearthside)
  await item(hearthside, 'villes.csv').click()
  await expect(panel(hearthside).getByText('Not UTF-8, so only to read.')).toBeVisible()
  await expect(panel(hearthside).getByRole('cell')).toHaveText(['Orléans', '5 €'])
  await panel(hearthside).getByRole('button', { name: 'Table' }).click()
  const text = panel(hearthside).locator('.cm-content')
  await expect(text).toContainText('Orléans;5 €')
  await text.click()
  await page.keyboard.type('mine')
  await page.keyboard.press('Meta+s')
  await expect(text).not.toContainText('mine')
  expect(readFileSync(join(hearthside.project, 'villes.csv')).equals(latin)).toBe(true)

  // From a search to the line, and it follows the disk there.
  await page.keyboard.press('Meta+Shift+f')
  await page.keyboard.type('line 140000 of')
  await panel(hearthside).locator('[data-result]').click()
  await expect(panel(hearthside).getByText('Larger than 2 MB, so only to read.')).toBeVisible()
  await expect(text.locator('.cm-line', { hasText: 'line 140000 of it' })).toBeInViewport()
  lines[139_999] = 'line 140000 of the agent'
  hearthside.write('big.log', lines.join('\n'))
  const line = text.locator('.cm-line', { hasText: 'line 140000 of the agent' })
  await expect(line).toBeInViewport()

  // It is still there after another tab, and Back finds the line too.
  const tab = (name: string) => panel(hearthside).getByRole('tab', { name })
  await tab('villes.csv').click()
  await expect(text).toContainText('Orléans;5 €')
  await tab('big.log').click()
  await expect(line).toBeInViewport()
  await page.keyboard.press('Meta+Shift+f')
  await page.keyboard.type('line 7 of')
  await panel(hearthside).locator('[data-result]', { hasText: 'line 7 of' }).click()
  await expect(text.locator('.cm-line', { hasText: 'line 7 of it' })).toBeInViewport()
  await page.keyboard.press('Control+-')
  await expect(line).toBeInViewport()
})

test('a chat says which project it is in, also in a small window', async ({ hearthside }) => {
  const { app, page } = hearthside
  await page.keyboard.press('Meta+b')
  await expect(hearthside.sidebar()).toBeHidden()
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(640, 500))
  const title = 'A title that is much longer than there is room for in the smallest window that there can be'
  await page.getByRole('button', { name: 'Rename' }).click()
  await page.locator('header').getByRole('textbox').fill(title)
  await page.keyboard.press('Enter')
  const heading = page.getByRole('heading', { level: 1, name: title })
  await expect(heading).toBeVisible()
  expect(await heading.evaluate((it) => it.scrollWidth > it.clientWidth)).toBe(true)
  const project = page.getByRole('button', { name: 'Open the project shop' })
  await expect(project).toHaveText('shop')
  expect(await project.evaluate((it) => it.scrollWidth <= it.clientWidth)).toBe(true)
  await expect(page.getByRole('toolbar', { name: 'Panels' }).getByRole('button').last()).toBeInViewport({ ratio: 1 })
  await project.click()
  await expect(page.getByRole('heading', { level: 1, name: 'shop' })).toBeVisible()
})

test('the header fits next to the sidebar, with a long project name and a ticket', async ({ hearthside }) => {
  const { app, page } = hearthside
  const main = page.getByRole('main')
  const rename = async (name: string) => {
    await main.getByRole('button', { name: 'Rename' }).click()
    await main.locator('header').getByRole('textbox').fill(name)
    await page.keyboard.press('Enter')
  }
  await rename('ADPLAT-7 A title that is much longer than there is room for')
  await page.getByRole('button', { name: 'Open the project shop' }).click()
  await hearthside.openRow('Tickets')
  const address = page.getByLabel('Ticket address')
  await address.fill('https://example.atlassian.net/browse/{{TICKET}}')
  await address.press('Enter')
  await rename('customer-statements-and-invoices')
  await hearthside.sidebar().getByText('ADPLAT-7').first().click()
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(640, 500))
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(640)
  await expect(hearthside.sidebar()).toBeVisible()
  await expect(main.locator('header').getByRole('link', { name: 'ADPLAT-7' })).toBeVisible()
  const project = page.getByRole('button', { name: 'Open the project customer-statements-and-invoices' })
  for (const it of [page.getByRole('heading', { level: 1 }), project])
    expect((await it.boundingBox())?.width).toBeGreaterThan(30)
  await expect(page.getByRole('toolbar', { name: 'Panels' }).getByRole('button').last()).toBeInViewport({ ratio: 1 })
})
