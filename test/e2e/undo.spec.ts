import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { expect, test, withHeldGit } from './harness.ts'

test('put files back, undo that, and start a new thread from an earlier message', async ({ hearthside }) => {
  const { page } = hearthside
  const file = join(hearthside.project, 'a.txt')
  await hearthside.send('write a.txt first')
  await expect(hearthside.transcript()).toContainText('Wrote it.')
  await hearthside.send('write a.txt second')
  await expect.poll(() => readFileSync(file, 'utf8')).toBe('write a.txt second')
  const undo = page.getByRole('button', { name: 'Put the files back to how they were here' })
  await expect(undo.first()).toBeEnabled()

  await undo.last().click()
  const question = page.getByRole('region', { name: 'Put files back' })
  await expect(question).toContainText('a.txtchanges back')
  await question.getByRole('button', { name: 'Put back 1 file' }).click()
  await expect(hearthside.transcript()).toContainText('Put 1 file back as before “write a.txt second”')
  // It is noted before the first file changes.
  await expect.poll(() => readFileSync(file, 'utf8')).toBe('write a.txt first')

  await page.getByRole('button', { name: 'Undo this' }).click()
  await question.getByRole('button', { name: 'Put back 1 file' }).click()
  await expect.poll(() => readFileSync(file, 'utf8')).toBe('write a.txt second')
  await expect(hearthside.transcript()).toContainText('Put 1 file back again')
  await undo.first().click()
  await expect(question).toContainText('a.txtgoes')
  await question.getByRole('button', { name: 'Put back 1 file' }).click()
  await expect.poll(() => existsSync(file)).toBe(false)

  await page.getByRole('button', { name: 'New chat from here' }).last().click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(/· fork$/)
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue(/^write a\.txt second/)
  await expect(hearthside.transcript()).toContainText('write a.txt first')
  await expect(hearthside.transcript()).not.toContainText('write a.txt second')
})

test('a new chat from a message can start from the files before it', async ({ hearthside }) => {
  const { page, project } = hearthside
  hearthside.write('mine.txt', 'mine')
  await hearthside.send('write attempt.txt')
  await expect(hearthside.transcript()).toContainText('Wrote it.')
  await page.getByRole('button', { name: 'New chat from here' }).click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(/· fork$/)
  await page.getByRole('button', { name: /^Works in/ }).click()
  const menu = page.getByRole('dialog', { name: 'Where to work' })
  await menu.getByRole('button', { name: 'New worktree…' }).click()
  const from = menu.getByRole('button', { name: /^From / })
  await expect(from).toHaveText('From the files before your message')
  await from.click()
  await page.getByLabel('Search branches').fill('main')
  await page.keyboard.press('Enter')
  await expect(from).toHaveText('From main')
  await from.click()
  await menu.getByRole('button', { name: 'The files before your message' }).click()
  await page.getByLabel('Branch', { exact: true }).fill('again')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('button', { name: /^Works in/ })).toHaveText('again')
  const folder = join(dirname(project), 'shop-again')
  await expect.poll(() => existsSync(join(folder, 'mine.txt'))).toBe(true)
  expect([existsSync(join(folder, 'attempt.txt')), existsSync(join(project, 'attempt.txt'))]).toEqual([false, true])
})

test('a new chat after an undo says what was tried, unless something was typed', async ({ hearthside }) => {
  const { page } = hearthside
  const message = page.getByLabel('Message', { exact: true })
  const forkIt = async () => {
    await page.getByRole('button', { name: 'New chat from here' }).last().click()
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(/· fork$/)
  }
  await hearthside.send('write slow.txt')
  await expect(hearthside.transcript()).toContainText('Wrote it.')
  await page.getByRole('button', { name: 'Put the files back to how they were here' }).click()
  await page.getByRole('button', { name: 'Put back 1 file' }).click()
  await expect(hearthside.transcript()).toContainText('Put 1 file back')
  await forkIt()
  await expect(message).toHaveValue('write slow.txt')
  await expect(message).toHaveValue(
    'write slow.txt\n\nTried and undone: a retry inside the worker. The upload tests failed.',
  )
  await page.getByRole('navigation').getByText('write slow.txt', { exact: true }).click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('write slow.txt')
  await forkIt()
  await message.press('End')
  await message.pressSequentially(' again')
  await page.waitForTimeout(3_000)
  await expect(message).toHaveValue('write slow.txt again')
})

test('brings back what a git command threw away, and leaves the rest', async ({ hearthside }) => {
  const { page } = hearthside
  const report = join(hearthside.project, 'docs/report.md')
  hearthside.write('docs/report.md', 'old')
  hearthside.git('add', '-A')
  hearthside.git('-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-qm', 'docs')
  hearthside.write('docs/report.md', 'mine')
  await hearthside.send('git restore docs/')
  const chat = hearthside.transcript()
  await expect(chat.getByText('Threw away changes that were in no commit: docs/report.md')).toBeVisible()
  expect(readFileSync(report, 'utf8')).toBe('old')
  hearthside.write('src/cart.ts', 'later')
  await page.getByRole('button', { name: 'Undo this' }).click()
  const question = page.getByRole('region', { name: 'Put files back' })
  await expect(question).toContainText('As before “git restore docs/”:')
  await expect(question.getByRole('listitem')).toHaveText(['docs/report.mdchanges back'])
  await question.getByRole('button', { name: 'Put back 1 file' }).click()
  await expect(chat).toContainText('Put 1 file back as before “git restore docs/”')
  await expect.poll(() => readFileSync(report, 'utf8')).toBe('mine')
  await page.getByRole('button', { name: 'Undo this' }).last().click()
  await expect(question).toContainText('As before that:')
  await expect(question.getByRole('listitem')).toHaveText(['docs/report.mdchanges back'])
})

test('puts back only what the list showed, and shows the new one', async ({ hearthside }) => {
  const { page } = hearthside
  const [a, b] = ['a.txt', 'b.txt'].map((name) => join(hearthside.project, name)) as [string, string]
  await hearthside.send('write a.txt first')
  await expect(hearthside.transcript()).toContainText('Wrote it.')
  await page.getByRole('button', { name: 'Put the files back to how they were here' }).click()
  const question = page.getByRole('region', { name: 'Put files back' })
  await expect(question.getByRole('listitem')).toHaveText(['a.txtgoes'])
  writeFileSync(b, 'mine')
  await question.getByRole('button', { name: 'Put back 1 file' }).click()
  await expect(page.getByText('The files changed meanwhile. Look again.')).toBeVisible()
  await expect(question.getByRole('listitem')).toHaveText(['a.txtgoes', 'b.txtgoes'])
  expect([a, b].map((path) => existsSync(path))).toEqual([true, true])
  await question.getByRole('button', { name: 'Put back 2 files' }).click()
  await expect.poll(() => [a, b].map((path) => existsSync(path))).toEqual([false, false])
  await expect(page.getByText('The files changed meanwhile. Look again.')).toHaveCount(0)
})

test('the undo arrow says that it looks', async ({ hearthside }) => {
  const held = await withHeldGit(hearthside, '*--no-renames*')
  const { page } = hearthside
  await hearthside.send('write a.txt first')
  await expect(hearthside.transcript()).toContainText('Wrote it.')
  const undo = page.getByRole('button', { name: 'Put the files back to how they were here' })
  await expect(undo).toBeEnabled()
  writeFileSync(held, '')
  await undo.click()
  await expect(undo).toHaveAttribute('aria-busy', 'true')
  await expect(undo).toHaveCSS('opacity', '0.4')
  await expect(undo).toBeFocused()
  rmSync(held)
  await expect(page.getByRole('region', { name: 'Put files back' })).toBeVisible()
  await expect(undo).toHaveAttribute('aria-busy', 'false')
})

test('says that files are being put back, not that the agent starts', async ({ hearthside }) => {
  const { page } = hearthside
  const file = join(hearthside.project, 'a.txt')
  await hearthside.send('write a.txt first')
  await expect(hearthside.transcript()).toContainText('Wrote it.')
  await page.getByRole('button', { name: 'Put the files back to how they were here' }).click()
  const putBack = page.getByRole('button', { name: 'Put back 1 file' })
  await expect(putBack).toBeVisible()
  const slow = join(hearthside.home, 'slow')
  writeFileSync(slow, '')
  hearthside.git('config', 'filter.slow.clean', `while [ -e '${slow}' ]; do sleep 0.1; done; cat`)
  appendFileSync(join(hearthside.project, '.git', 'info', 'attributes'), 'a.txt filter=slow\n')
  writeFileSync(file, 'changed since')

  await putBack.click()
  await expect(hearthside.transcript().getByText('Putting files back…')).toBeVisible()
  await expect(putBack).toBeDisabled()
  await expect(hearthside.transcript()).not.toContainText('Starting')
  await expect(hearthside.sidebar()).toContainText('Putting files back')
  // It isn't left halfway.
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Queue', exact: true })).toBeVisible()
  rmSync(slow)
  await expect.poll(() => existsSync(file)).toBe(false)
  await expect(hearthside.transcript()).not.toContainText('Putting files back…')
})

test('undo says what stays, as there is no copy of it', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('hello')
  const undo = page.getByRole('button', { name: 'Put the files back to how they were here' })
  await expect(undo).toBeEnabled()
  const question = page.getByRole('region', { name: 'Put files back' })
  await undo.click()
  await expect(question).toContainText('The files are still as they were then.')
  await question.getByRole('button', { name: 'Close' }).click()

  const film = join(hearthside.project, 'film.mov')
  writeFileSync(film, '')
  truncateSync(film, 11 * 1024 * 1024)
  await undo.click()
  await expect(question).toContainText('Undo changes nothing:film.movstays')
  await expect(question).toContainText('What stays can’t be copied')
  await expect(question.getByRole('button')).toHaveText(['Close'])
  await question.getByRole('button', { name: 'Close' }).click()

  const file = join(hearthside.project, 'a.txt')
  writeFileSync(file, 'new')
  await undo.click()
  await expect(question.getByRole('listitem')).toHaveText(['a.txtgoes', 'film.movstays'])
  await question.getByRole('button', { name: 'Put back 1 file' }).click()
  await expect.poll(() => existsSync(file)).toBe(false)
  expect(existsSync(film)).toBe(true)
})

test('undo names the files elsewhere that it does not put back', async ({ hearthside }) => {
  // The home folder of a test is among what is there only for a while, unless that is somewhere else.
  const passing = join(hearthside.home, 'passing')
  mkdirSync(passing)
  await hearthside.app.close()
  await hearthside.launch({ TMPDIR: passing })
  const { page } = hearthside
  const price = join(hearthside.home, 'price.ts')
  await hearthside.send(`outside ${price}`)
  await expect(hearthside.transcript()).toContainText('It is there.')
  const undo = page.getByRole('button', { name: 'Put the files back to how they were here' })
  await expect(undo).toBeEnabled()
  const question = page.getByRole('region', { name: 'Put files back' })
  await undo.click()
  await expect(question).toHaveText(`Not put back, as outside this repo:${price}Close`)
  await question.getByRole('button', { name: 'Close' }).click()

  hearthside.write('a.txt', 'new')
  await undo.click()
  await expect(question.getByRole('listitem')).toHaveText(['a.txtgoes', price])
  await question.getByRole('button', { name: 'Put back 1 file' }).click()
  await expect.poll(() => existsSync(join(hearthside.project, 'a.txt'))).toBe(false)
  expect(existsSync(price)).toBe(true)
})
