import { expect, type Hearthside, OPUS, test } from './harness.ts'

const box = ({ page }: Hearthside) => page.getByLabel('Message', { exact: true })
const card = ({ page }: Hearthside) => page.getByRole('region', { name: 'On the side' })
const field = (hearthside: Hearthside) => card(hearthside).getByLabel('Ask on the side')
const answer = (hearthside: Hearthside) => card(hearthside).getByRole('status')
const stop = ({ page }: Hearthside) => page.getByRole('button', { name: 'Stop', exact: true })
const pasteImage = (hearthside: Hearthside) =>
  box(hearthside).evaluate(async (element) => {
    const canvas = document.createElement('canvas')
    canvas.getContext('2d')?.fillRect(0, 0, 9, 9)
    const image = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve))
    const clipboardData = new DataTransfer()
    clipboardData.items.add(new File([image ?? ''], 'a.png', { type: 'image/png' }))
    element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }))
  })

test('ask the agent something on the side while it works', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('hold on')
  await expect(stop(hearthside)).toBeVisible()
  await expect(hearthside.transcript().getByRole('status')).not.toHaveText(/Starting/)
  await hearthside.send('queued')
  await box(hearthside).fill('my draft')
  await page.keyboard.press('Meta+;')
  await expect(field(hearthside)).toBeFocused()
  await page.keyboard.type('why?')
  await page.keyboard.press('Enter')
  await expect(answer(hearthside)).toHaveText('Aside 1: why?')
  // It knows the one before.
  await page.keyboard.type('and now?')
  await page.keyboard.press('Enter')
  await expect(answer(hearthside)).toHaveText('Aside 2: and now?')
  await expect(field(hearthside)).toHaveValue('')
  await expect(box(hearthside)).toHaveValue('my draft')

  // Twice, which would stop the agent from the message box.
  await page.keyboard.press('Meta+;')
  await page.keyboard.type('this for ever')
  await page.keyboard.press('Enter')
  await expect(answer(hearthside)).toHaveText('Asking…')
  await page.keyboard.type('or this')
  await page.keyboard.press('Enter')
  await expect(answer(hearthside)).toHaveText('Aside 3: or this')
  await page.keyboard.type('that for ever')
  await page.keyboard.press('Enter')
  await expect(answer(hearthside)).toHaveText('Asking…')
  await page.keyboard.press('Escape')
  await expect(card(hearthside)).toBeHidden()
  await expect(box(hearthside)).toBeFocused()
  await expect(stop(hearthside)).toBeVisible()
  await expect(page.getByRole('list', { name: 'Queue' }).getByRole('listitem')).toHaveText(['queued'])

  await page.keyboard.press('Meta+;')
  await expect(answer(hearthside)).toBeHidden()
  await page.keyboard.press('Escape')
  hearthside.goOn()
  await expect(hearthside.transcript()).toContainText('Echo: queued')
  await expect(hearthside.transcript()).not.toContainText(/Aside|why\?/)
})

test('ask on the side about selected words', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send(`say 48213 ${'x'.repeat(600)}`)
  const words = hearthside.transcript().locator('.prose', { hasText: '48213' }).last()
  await expect(words).toBeVisible()
  const select = (to: number) =>
    words.evaluate(async (element, to) => {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
      const from = walker.nextNode()
      let [end, left] = [from, to]
      // A number is a node of its own.
      while (end?.nodeValue && left > end.nodeValue.length) {
        left -= end.nodeValue.length
        end = walker.nextNode()
      }
      if (!from || !end) throw new Error('There is too little text.')
      const { activeElement } = document
      if (activeElement instanceof HTMLElement) activeElement.blur()
      // The browser says so a moment later, and a key of the test could be there first.
      const told = new Promise<void>((resolve) =>
        document.addEventListener('selectionchange', ({ target }) => target === document && resolve()),
      )
      document.getSelection()?.setBaseAndExtent(from, 0, end, left)
      await told
    }, to)
  await select(5)
  await page.keyboard.press('Meta+;')
  await expect(field(hearthside)).toHaveValue('“48213” ')
  await expect(field(hearthside)).toBeFocused()
  await page.keyboard.type('what is this?')
  await page.keyboard.press('Enter')
  await expect(answer(hearthside)).toHaveText('Aside 1: “48213” what is this?')
  await select(600)
  await page.keyboard.press('Meta+;')
  await expect(field(hearthside)).toHaveValue(`“48213 ${'x'.repeat(494)}…” `)
  const fromPalette = async () => {
    await page.keyboard.press('Meta+k')
    await page.keyboard.type('ask on the side')
    await page.keyboard.press('Enter')
    await expect(field(hearthside)).toBeFocused()
  }
  await page.keyboard.press('Escape')
  await select(5)
  await fromPalette()
  await expect(field(hearthside)).toHaveValue('“48213” ')
  await page.keyboard.press('Escape')
  // Not what was selected before the message box took it away.
  await select(5)
  await box(hearthside).click()
  await fromPalette()
  await expect(field(hearthside)).toHaveValue('')
  await page.keyboard.press('Escape')
  await select(5)
  await box(hearthside).click()
  await hearthside.panel('Changes')
  await page.keyboard.press('Meta+;')
  await expect(field(hearthside)).toHaveValue('')
  // Also when something hides the chat.
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Fill the window' }).click()
  await expect(box(hearthside)).toBeHidden()
  await fromPalette()
})

test('ask about lines of a diff, without a message in the chat', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.write('queue.ts', 'const once = 1\nconst old = 2\nconst older = 3\nlast()\n')
  hearthside.git('add', '.')
  hearthside.git('commit', '-qm', 'Queue')
  hearthside.write('queue.ts', 'const once = 1\nawait retry(send, 3)\nawait done()\nlast()\n')
  await hearthside.send('hold on')
  await expect(stop(hearthside)).toBeVisible()
  await expect(hearthside.transcript().getByRole('status')).not.toHaveText(/Starting/)
  await hearthside.panel('Changes')
  await page.getByRole('button', { name: 'queue.ts', expanded: false }).click()
  const diff = page.getByLabel('Diff of queue.ts')
  const known = 'If the reason isn’t in this conversation, say so.'

  await diff.getByText('retry').click()
  await page.keyboard.press('Home')
  await page.keyboard.press('Shift+ArrowDown')
  await page.keyboard.press('Shift+ArrowDown')
  await page.getByRole('button', { name: 'Ask', exact: true }).click()
  await expect(field(hearthside)).toBeFocused()
  await page.keyboard.type('why three times?')
  await expect(field(hearthside)).toHaveValue('queue.ts:2-3 why three times?')
  await page.keyboard.press('Enter')
  await expect(answer(hearthside)).toHaveText(
    /Aside 1: queue.ts:2-3 why three times\?\s*queue.ts:2-3:\s*await retry\(send, 3\)\s*await done\(\)/,
  )
  await expect(answer(hearthside)).toContainText(known)
  await expect(card(hearthside).getByText('queue.ts:2-3 why three times?', { exact: true })).toBeVisible()

  // By key, the line with the cursor. And one that is gone.
  await diff.getByText('last').click()
  await page.keyboard.press('Meta+;')
  await expect(field(hearthside)).toHaveValue('queue.ts:4 ')
  await field(hearthside).fill('')
  await diff.locator('.cm-deletedLine', { hasText: 'older' }).click()
  await page.keyboard.press('Meta+;')
  await expect(field(hearthside)).toHaveValue('queue.ts:3 (removed) ')
  await page.keyboard.type('why?')
  await page.keyboard.press('Enter')
  await expect(answer(hearthside)).toContainText('const older = 3')

  // In a commit.
  await field(hearthside).press('Escape')
  await page.getByRole('toolbar', { name: 'Show' }).getByRole('button', { name: 'History' }).click()
  await page.getByRole('button', { name: /^Queue/ }).click()
  await page.getByRole('button', { name: 'queue.ts', expanded: false }).click()
  await diff.getByText('older').click()
  await page.keyboard.press('Meta+;')
  await expect(field(hearthside)).toHaveValue(`queue.ts:3 (in ${hearthside.git('rev-parse', 'HEAD').slice(0, 7)}) `)
  await field(hearthside).press('Escape')
  await expect(hearthside.transcript()).not.toContainText(/Aside|three times/)

  // Where there is no chat, nobody could be asked.
  hearthside.goOn()
  await expect(stop(hearthside)).toBeHidden()
  await hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
  await page.getByRole('toolbar', { name: 'Show' }).getByRole('button', { name: 'Uncommitted' }).click()
  await page.getByRole('button', { name: 'queue.ts', expanded: false }).click()
  await diff.getByText('retry').click()
  await page.keyboard.press('Shift+ArrowDown')
  await expect(page.getByRole('button', { name: 'Stage', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Ask', exact: true })).toBeHidden()
  await page.keyboard.press('Meta+;')
  await expect(card(hearthside)).toBeHidden()
})

test('ask about a line of a diff by key while chats are compared', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.write('queue.ts', 'const older = 3\nlast()\n')
  hearthside.git('add', '.')
  hearthside.git('commit', '-qm', 'Queue')
  await hearthside.send('First')
  await expect(hearthside.transcript()).toContainText('Echo: First')
  await hearthside.compare('Go on')
  await expect(hearthside.side(OPUS).getByRole('button', { name: `Keep ${OPUS}’s` })).toBeEnabled()
  hearthside.write('queue.ts', 'await retry()\nlast()\n')
  await hearthside.panel('Changes')
  await page.getByRole('button', { name: 'queue.ts', expanded: false }).click()
  await page.getByLabel('Diff of queue.ts').locator('.cm-deletedLine', { hasText: 'older' }).click()
  await page.keyboard.press('Meta+;')
  await expect(field(hearthside)).toHaveValue('queue.ts:1 (removed) ')
  await expect(field(hearthside)).toBeFocused()
})

test('see why there is no answer, and send it as a message', async ({ hearthside }) => {
  const { page } = hearthside
  const asMessage = card(hearthside).getByRole('button', { name: 'Send as message' })
  // No agent is started for it.
  await box(hearthside).fill('/btw')
  await page.getByRole('button', { name: 'Compare models…' }).click()
  await page.keyboard.press('Enter')
  await expect(field(hearthside)).toBeFocused()
  await expect(asMessage).toBeDisabled()
  await page.keyboard.type('hello')
  await page.keyboard.press('Enter')
  await expect(answer(hearthside)).toHaveText('Claude isn’t running in this chat now.')
  await asMessage.click()
  await expect(card(hearthside)).toBeHidden()
  await expect(box(hearthside)).toBeFocused()
  await expect(hearthside.transcript()).toContainText('Echo: hello')

  await hearthside.send('/btw keep going until it is in the file')
  await expect(answer(hearthside)).toHaveText('Claude needs a tool to answer that.')
  await expect(page.getByRole('switch', { name: /Keep going/ })).toBeHidden()
  await expect(box(hearthside)).toHaveValue('')
  // It stays with its chat.
  await hearthside.newThread()
  await expect(card(hearthside)).toBeHidden()
  await hearthside.sidebar().getByRole('button', { name: 'Claude hello' }).click()
  await expect(answer(hearthside)).toHaveText('Claude needs a tool to answer that.')
  await expect(box(hearthside)).toBeFocused()
  await expect(hearthside.transcript()).not.toContainText('in the file')

  await pasteImage(hearthside)
  await expect(page.getByRole('button', { name: 'Remove image' })).toBeVisible()
  // Refused before it leaves the message box, so that the image stays with its text.
  await hearthside.send('/btw what is this?')
  await expect(page.getByText('An image can’t go with a question on the side.')).toBeVisible()
  await expect(box(hearthside)).toHaveValue('/btw what is this?')
  await expect(page.getByRole('button', { name: 'Remove image' })).toBeVisible()
  await hearthside.send('what is this?')
  await expect(hearthside.transcript()).toContainText('Echo: what is this?')
  await expect(hearthside.transcript().getByRole('button', { name: 'Enlarge image' })).toBeVisible()
})

test('the message box stays in sight below all that can be above it', async ({ hearthside }) => {
  const { app, page } = hearthside
  const queue = page.getByRole('list', { name: 'Queue' })
  const permissions = page.getByLabel('Permissions')
  const isInSight = async (what: string) => {
    for (const part of [page.getByRole('heading', { level: 1 }), box(hearthside), stop(hearthside), permissions])
      await expect(part, what).toBeInViewport({ ratio: 1 })
    expect(await page.evaluate(() => document.documentElement.scrollHeight - innerHeight), what).toBe(0)
  }
  await hearthside.send('hold on')
  await expect(stop(hearthside)).toBeVisible()
  await expect(hearthside.transcript().getByRole('status')).not.toHaveText(/Starting/)
  for (const text of ['one', 'two', 'three', 'four', 'five', 'six']) await hearthside.send(text)
  await hearthside.send('! sleep 600')
  await expect(page.getByRole('list', { name: 'Your commands' })).toBeVisible()
  await page.keyboard.press('Meta+;')
  await field(hearthside).fill(`why? ${'word '.repeat(700)}`)
  await page.keyboard.press('Enter')
  await expect(answer(hearthside)).toContainText('Aside 1')
  await box(hearthside).fill('a line\n'.repeat(12))
  await isInSight('As the window is at first')
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(640, 400))
  await expect.poll(() => page.evaluate(() => innerHeight)).toBe(400)
  await isInSight('In the smallest window')
  await hearthside.panel('Terminal')
  await expect(page.locator('.xterm-screen')).toBeVisible()
  await isInSight('With the terminal')
  const removes = page.getByRole('button', { name: 'Remove image' })
  for (let count = 1; count <= 6; count++) {
    await pasteImage(hearthside)
    await expect(removes).toHaveCount(count)
  }
  await isInSight('With images too')
  await removes.last().focus()
  await expect(removes.last()).toBeInViewport({ ratio: 1 })
  await hearthside.panel('Terminal')
  // By keyboard all of it is there.
  await page.keyboard.press('Meta+;')
  await expect(field(hearthside)).toBeInViewport({ ratio: 1 })
  await queue.getByRole('button', { name: 'Delete queued' }).last().focus()
  await expect(queue.getByRole('button', { name: 'Delete queued' }).last()).toBeInViewport({ ratio: 1 })
})
