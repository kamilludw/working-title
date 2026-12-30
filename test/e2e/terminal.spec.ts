import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, type Hearthside, test } from './harness.ts'

test.beforeEach(({ hearthside }) => {
  // Without startup files, zsh asks what to do about that.
  writeFileSync(join(hearthside.home, '.zshrc'), 'PROMPT="%1~ $ "\nunsetopt PROMPT_SP\n')
})

const screen = ({ page }: Hearthside) => page.locator('.xterm-rows')
const tabs = ({ page }: Hearthside) => page.getByRole('tab')
/** Gives it the focus. */
const click = ({ page }: Hearthside) => page.locator('.xterm-screen').click()
const enter = async ({ page }: Hearthside, text: string) => {
  await page.keyboard.type(text)
  await page.keyboard.press('Enter')
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Not with ⌘C and ⌘V, which take the clipboard of whoever uses this computer. */
const paste = ({ page }: Hearthside, text: string) =>
  page.evaluate((text) => {
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/plain', text)
    const options = { bubbles: true, cancelable: true, clipboardData }
    document.activeElement?.dispatchEvent(new ClipboardEvent('paste', options))
  }, text)
const copied = ({ page }: Hearthside) =>
  page.evaluate(() => {
    const clipboardData = new DataTransfer()
    const options = { bubbles: true, cancelable: true, clipboardData }
    document.activeElement?.dispatchEvent(new ClipboardEvent('copy', options))
    return clipboardData.getData('text/plain')
  })

test('type in a shell, that goes on while hidden and after a reload, and ends with the app', async ({ hearthside }) => {
  const { page } = hearthside
  const message = page.getByLabel('Message', { exact: true })
  await message.fill('half a thought')
  await page.keyboard.press('Meta+j')
  await expect(screen(hearthside)).toContainText('shop $')
  await enter(hearthside, 'echo $(( 40 + 2 )) $TERM; sleep 311 & echo $! > pid')
  await expect(screen(hearthside)).toContainText('42 xterm-256color')
  await expect(tabs(hearthside)).toHaveText(['shop'])

  await page.keyboard.press('Meta+j')
  await expect(screen(hearthside)).toBeHidden()
  await expect(message).toBeFocused()
  await page.keyboard.press('Meta+j')
  await expect(screen(hearthside)).toContainText('42 xterm-256color')
  await enter(hearthside, 'echo back')
  await expect(screen(hearthside)).toContainText('back')

  await page.reload()
  await expect(screen(hearthside)).toContainText('42 xterm-256color')
  await click(hearthside)
  await enter(hearthside, 'clear; echo $(( 1000 - 1 ))')
  await expect(screen(hearthside)).toContainText('999')
  await expect(screen(hearthside)).not.toContainText('42 xterm')

  const pid = Number(readFileSync(join(hearthside.project, 'pid'), 'utf8'))
  expect(alive(pid)).toBe(true)
  await hearthside.restart()
  expect(alive(pid)).toBe(false)
})

test('several terminals, named after what runs, that ask before a program is stopped', async ({ hearthside }) => {
  const { app, page } = hearthside
  await page.keyboard.press('Meta+Shift+j')
  await expect(screen(hearthside)).toContainText('shop $')
  await enter(hearthside, 'sleep 311')
  await expect(tabs(hearthside)).toHaveText(['sleep'])
  await page.keyboard.press('Meta+Shift+j')
  await expect(tabs(hearthside)).toHaveText(['sleep', 'shop'])
  await expect(screen(hearthside)).toContainText('shop $')
  await enter(hearthside, 'mkdir deep && cd deep')
  await expect(tabs(hearthside)).toHaveText(['sleep', 'deep'])

  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async (_, options?: { message: string }) => {
      Object.assign(globalThis, { asked: options?.message })
      return { response: 1, checkboxChecked: false }
    }
  })
  await page.getByRole('button', { name: 'Close sleep' }).click()
  await expect.poll(() => app.evaluate(() => (globalThis as { asked?: string }).asked)).toBe('Stop “sleep”?')
  await expect(tabs(hearthside)).toHaveCount(2)
  await hearthside.answer(0)
  await page.getByRole('button', { name: 'Close sleep' }).click()
  await expect(tabs(hearthside)).toHaveText(['deep'])

  // Another chat has terminals of its own. Without a draft it would be the same one.
  await page.getByLabel('Message', { exact: true }).fill('later')
  await page.keyboard.press('Meta+n')
  await expect(page.getByRole('button', { name: 'New terminal' }).last()).toBeVisible()
  await expect(tabs(hearthside)).toHaveCount(0)
  await hearthside.sidebar().getByText('New chat', { exact: true }).last().click()
  await expect(tabs(hearthside)).toHaveText(['deep'])

  await click(hearthside)
  await page.keyboard.press('Control+d')
  await expect(page.getByRole('region', { name: 'Terminal' })).toBeHidden()
  await expect(page.getByLabel('Message', { exact: true })).toBeFocused()
})

test('copy, paste, clear, links and sending to the chat', async ({ hearthside }) => {
  const { app, page } = hearthside
  hearthside.write('src/app.ts', '')
  await app.evaluate(({ shell }) => {
    shell.openExternal = async (url) => {
      Object.assign(globalThis, { opened: url })
    }
  })
  await page.keyboard.press('Meta+j')
  await expect(screen(hearthside)).toContainText('shop $')
  await enter(hearthside, 'clear; echo src/app.ts:12:5 nope/app.ts:3 http://localhost:5173/x; echo ```')
  // Ctrl+C also discards whatever the shell hasn't read yet.
  await expect(screen(hearthside)).toContainText('bquote>')
  await page.keyboard.press('Control+c')
  await enter(hearthside, 'clear; echo src/app.ts:12:5 nope/app.ts:3 http://localhost:5173/x')
  const output = screen(hearthside).locator('> div').first()
  await expect(output).toHaveText(/^src\/app.ts:12:5 nope\/app.ts:3 http:\/\/localhost:5173\/x\s*$/)

  const box = await output.boundingBox()
  if (!box) throw new Error('no output')
  const width = 7.22
  const clickAt = async (column: number, isLink = true) => {
    const moveTo = (to: number) => page.mouse.move((box?.x ?? 0) + to * width, (box?.y ?? 0) + 8, { steps: 3 })
    await moveTo(column)
    // Whether a path is a file is asked first. xterm shows an answer that comes after a move only at the next one.
    if (isLink)
      await expect(async () => {
        await moveTo(column + 1)
        await moveTo(column)
        await expect(page.locator('.xterm-cursor-pointer')).toBeVisible({ timeout: 300 })
      }).toPass({ timeout: 20_000 })
    else await page.waitForTimeout(400)
    await page.mouse.click((box?.x ?? 0) + column * width, (box?.y ?? 0) + 8)
  }
  await clickAt(20, false)
  const files = page.getByRole('complementary', { name: 'Files' })
  await expect(files).toBeHidden()
  await clickAt(4)
  await expect(files.getByRole('tab', { name: 'app.ts' })).toBeVisible()
  await clickAt(45)
  await expect
    .poll(() => app.evaluate(() => (globalThis as { opened?: string }).opened))
    .toBe('http://localhost:5173/x')

  await page.mouse.dblclick(box.x + 18 * width, box.y + 8)
  const send = page.getByRole('button', { name: 'Send to chat' })
  await expect(send).toBeVisible()
  expect(await copied(hearthside)).toContain('nope/app.ts')
  await send.click()
  const message = page.getByLabel('Message', { exact: true })
  await expect(message).toHaveValue(/^```\nnope\/app.ts\S*\n```\n\n$/)
  await expect(message).toBeFocused()

  await click(hearthside)
  await paste(hearthside, 'echo one\necho two')
  // Bracketed, so it waits for Enter.
  await expect(screen(hearthside)).toContainText('echo two')
  await page.waitForTimeout(300)
  expect(await screen(hearthside).innerText()).not.toMatch(/^one/m)
  await page.keyboard.press('Enter')
  await expect(screen(hearthside)).toContainText(/onetwo/)

  await page.keyboard.press('Meta+k')
  await expect(page.getByRole('dialog')).toBeHidden()
  await expect(screen(hearthside)).not.toContainText('two')
  await expect(screen(hearthside)).toContainText('shop $')
  await page.reload()
  await expect(screen(hearthside)).toContainText('shop $')
  await expect(screen(hearthside)).not.toContainText('two')
})

test('move by words, except in a program that has the whole screen', async ({ hearthside }) => {
  const { page } = hearthside
  await page.keyboard.press('Meta+j')
  await expect(screen(hearthside)).toContainText('shop $')
  await page.keyboard.type('clear; echo one two three')
  await page.keyboard.press('Alt+ArrowLeft')
  await page.keyboard.press('Alt+ArrowLeft')
  await page.keyboard.type('Y')
  await page.keyboard.press('Alt+ArrowRight')
  await page.keyboard.type('Z')
  await page.keyboard.press('Enter')
  await expect(screen(hearthside)).toContainText('one Ytwo Zthree')
  await enter(hearthside, "clear; printf '\\e[?1049h'; cat -v")
  await expect(screen(hearthside)).not.toContainText('three')
  await page.waitForTimeout(500)
  await page.keyboard.press('Alt+ArrowLeft')
  await expect(screen(hearthside)).toContainText('^[[1;3D')
  // Not what shells take for those: ⌃A changes a number in vim.
  for (const key of ['ArrowLeft', 'ArrowRight', 'Backspace']) await page.keyboard.press(`Meta+${key}`)
  await page.keyboard.type('.')
  await expect(screen(hearthside)).toContainText('^[[1;3D^[[H^[[F.')
  await page.keyboard.press('Control+c')
  await enter(hearthside, "printf '\\e[?1h'; cat -v")
  await page.waitForTimeout(500)
  await page.keyboard.press('Meta+ArrowLeft')
  await expect(screen(hearthside)).toContainText('^[OH')
})

test('⌘← and ⌘→ move in vim, and change nothing', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.write('port.txt', 'port 8080\n')
  await page.keyboard.press('Meta+j')
  await expect(screen(hearthside)).toContainText('shop $')
  await enter(hearthside, 'vim -u NONE port.txt')
  await expect(screen(hearthside)).toContainText('~')
  await page.keyboard.press('Meta+ArrowRight')
  await page.keyboard.press('Meta+ArrowLeft')
  await page.keyboard.press('Meta+Backspace')
  await page.keyboard.type('iMY ')
  await page.keyboard.press('Escape')
  await enter(hearthside, ':wq')
  await expect(screen(hearthside)).toContainText('shop $')
  expect(readFileSync(join(hearthside.project, 'port.txt'), 'utf8')).toBe('MY port 8080\n')
})

test('find in what a terminal printed, and go on typing', async ({ hearthside }) => {
  const { page } = hearthside
  await page.keyboard.press('Meta+j')
  await expect(screen(hearthside)).toContainText('shop $')
  await enter(hearthside, 'clear; for n in {1..300}; do echo "Line-$n 漢字 end"; done')
  await expect(screen(hearthside)).toContainText('Line-300')
  await page.keyboard.press('Meta+f')
  const field = page.getByRole('textbox', { name: 'Find in terminal' })
  await expect(field).toBeFocused()
  await page.keyboard.type('line-17')
  const bar = page.getByRole('search')
  // 17 and 170 to 179.
  await expect(bar).toContainText('11 of 11')
  await expect(screen(hearthside)).toContainText('Line-179')
  await expect(screen(hearthside)).not.toContainText('Line-300')
  await page.keyboard.press('Shift+Enter')
  await expect(bar).toContainText('1 of 11')
  await expect(screen(hearthside)).toContainText('Line-17 ')
  await page.keyboard.press('Enter')
  await expect(bar).toContainText('11 of 11')
  await page.keyboard.press('Enter')
  await expect(bar).toContainText('10 of 11')
  await page.keyboard.press('Shift+Enter')
  await expect(bar).toContainText('11 of 11')
  // The field again, not the one of the chat.
  await page.keyboard.press('Meta+f')
  await expect(page.getByRole('search')).toHaveCount(1)
  await field.fill('字 END')
  await expect(bar).toContainText('300 of 300')
  await page.keyboard.press('Enter')
  await expect(bar).toContainText('299 of 300')
  await field.fill('nowhere')
  await expect(bar).toContainText('None')
  await page.keyboard.press('Escape')
  await expect(bar).toBeHidden()
  await enter(hearthside, 'echo $(( 40 + 2 ))')
  await expect(screen(hearthside)).toContainText('42shop $')
})

test('find across a wrap that a wide character left a gap at', async ({ hearthside }) => {
  const { page } = hearthside
  await page.keyboard.press('Meta+j')
  await expect(screen(hearthside)).toContainText('shop $')
  // One of them has the gap, whether the number of columns is odd or even.
  await enter(
    hearthside,
    "clear; printf '漢%.0s' {1..200}; echo; echo -n x; printf '漢%.0s' {1..200}; echo $(( 40 + 2 ))",
  )
  await expect(screen(hearthside)).toContainText('漢42')
  await page.keyboard.press('Meta+f')
  await page.getByRole('textbox', { name: 'Find in terminal' }).fill('漢'.repeat(200))
  await expect(page.getByRole('search')).toContainText('2 of 2')
})

test('emoji take two columns, as shells and editors reckon', async ({ hearthside }) => {
  const { page } = hearthside
  await page.keyboard.press('Meta+j')
  await expect(screen(hearthside)).toContainText('shop $')
  // Goes to the fifth column.
  await enter(hearthside, "clear; printf '🚀✅\\033[5G%s\\n' $(( 40 + 2 ))")
  await expect(screen(hearthside)).toContainText('🚀✅42')
})

test('send what was selected while finding', async ({ hearthside }) => {
  const { page } = hearthside
  await page.keyboard.press('Meta+j')
  await expect(screen(hearthside)).toContainText('shop $')
  await enter(hearthside, 'clear; echo TypeError; echo stack')
  const row = (text: string) =>
    screen(hearthside)
      .locator('> div')
      .filter({ hasText: new RegExp(`^${text}\\s*$`) })
  await expect(row('stack')).toBeVisible()
  await page.keyboard.press('Meta+f')
  const field = page.getByRole('textbox', { name: 'Find in terminal' })
  await field.fill('typeerror')
  const bar = page.getByRole('search')
  await expect(bar).toContainText('1 of 1')
  const send = page.getByRole('button', { name: 'Send to chat' })
  await expect(send).toBeHidden()
  await row('stack').dblclick({ position: { x: 10, y: 8 }, force: true })
  await expect(send).toBeVisible()
  await field.press('Escape')
  await expect(bar).toBeHidden()
  await expect(send).toBeVisible()
  // A match alone goes with the bar, but not what the user selected before it.
  await page.keyboard.press('Meta+f')
  await send.click()
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue(/^```\nstack\n```\n\n$/)
})

test('run what the project offers', async ({ hearthside }) => {
  const { page } = hearthside
  // Or npm asks its registry for a newer npm first.
  writeFileSync(join(hearthside.home, '.npmrc'), 'update-notifier=false\n')
  hearthside.write('package.json', '{"scripts":{"dev":"sleep 311"}}')
  hearthside.write(
    'apps/web/package.json',
    '{"scripts":{"test":"node -e \\"process.exit(+require(\'fs\').existsSync(\'bad\'))\\""}}',
  )
  hearthside.write('Makefile', 'build:\n\t@echo built\n')
  await page.keyboard.press('Meta+k')
  await page.keyboard.type('project command')
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('dialog', { name: 'Project commands' })
  await expect(dialog.getByRole('option')).toHaveText(['dev', 'buildmake', 'testapps/web'])
  await page.keyboard.type('web')
  await page.keyboard.press('Enter')
  // On a busy Mac npm alone takes seconds to start.
  await expect(page.getByRole('tab', { name: 'Succeeded web test' })).toBeVisible({ timeout: 60_000 })
  hearthside.write('apps/web/bad', '')
  await page.getByRole('button', { name: 'Run again' }).click()
  await expect(page.getByRole('tab', { name: 'Failed web test' })).toBeVisible({ timeout: 60_000 })
  await expect(tabs(hearthside)).toHaveCount(1)
  await page.getByRole('button', { name: 'Run a project command' }).click()
  await page.keyboard.type('dev')
  await expect(dialog.getByRole('option')).toHaveText(['dev'])
  await page.keyboard.press('Enter')
  await expect(page.getByRole('tab', { name: 'Running dev' })).toBeVisible()
  await expect(page.getByRole('tab', { name: 'Running dev' })).toHaveAttribute('aria-selected', 'true')
})

test('a command that runs in another chat of the folder is shown there, not started again', async ({ hearthside }) => {
  const { page } = hearthside
  hearthside.write('Makefile', 'dev:\n\t@sleep 311\nbuild:\n\t@echo built\n')
  const dialog = page.getByRole('dialog', { name: 'Project commands' })
  const choose = async () => {
    // In a terminal ⌘K clears it.
    await page.getByLabel('Message', { exact: true }).click()
    await page.keyboard.press('Meta+k')
    await page.keyboard.type('project command')
    await page.keyboard.press('Enter')
    await expect(dialog.getByRole('option')).toHaveCount(2)
  }
  const heading = page.getByRole('heading', { level: 1 })
  await hearthside.send('hello')
  await expect(heading).toHaveText('hello')
  await choose()
  await page.keyboard.press('Enter')
  const dev = page.getByRole('tab', { name: 'Running dev' })
  await expect(dev).toBeVisible()
  await page.keyboard.press('Meta+Shift+j')
  await expect(tabs(hearthside)).toHaveCount(2)
  await expect(dev).toHaveAttribute('aria-selected', 'false')

  await hearthside.newThread()
  await expect(tabs(hearthside)).toHaveCount(0)
  await choose()
  await expect(dialog.getByRole('option')).toHaveText([/^devmake · runs in “hello”/, 'buildmake'])
  await page.keyboard.press('Enter')
  await expect(heading).toHaveText('hello')
  await expect(tabs(hearthside)).toHaveCount(2)
  await expect(dev).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator('.xterm-helper-textarea')).toBeFocused()

  // Where it runs itself, nothing is said about it.
  await choose()
  await expect(dialog.getByRole('option')).toHaveText(['devmake', 'buildmake'])
  await page.keyboard.press('Escape')
  await hearthside.newThread()
  await choose()
  await page.keyboard.press('Meta+Enter')
  await expect(dev).toBeVisible()
  await expect(heading).toHaveText('New chat')
})

test('a flood does not freeze the window, and the terminal can fill it', async ({ hearthside }) => {
  const { page } = hearthside
  await page.keyboard.press('Meta+j')
  await expect(screen(hearthside)).toContainText('shop $')
  await enter(hearthside, 'yes')
  // Not the word itself: ⌃C before it runs would be lost.
  await expect(screen(hearthside)).toContainText('yyy')
  await page.getByRole('button', { name: 'Fill the window' }).click()
  await expect(page.getByLabel('Message', { exact: true })).toBeHidden()
  await page.keyboard.press('Control+c')
  // The size follows a moment later.
  await expect(async () => {
    await enter(hearthside, 'clear; stty size')
    await expect(screen(hearthside)).toContainText(/^(3[6-9]|[4-9]\d) \d+/, { timeout: 1_000 })
  }).toPass()
  await page.getByRole('button', { name: 'Show the chat too' }).click()
  await expect(page.getByLabel('Message', { exact: true })).toBeVisible()
})

test('a paste can not end itself, and nothing typed during a replay is lost', async ({ hearthside }) => {
  const { page } = hearthside
  await page.keyboard.press('Meta+j')
  await expect(screen(hearthside)).toContainText('shop $')
  await paste(hearthside, 'echo a\x1b[201~\ntouch pasted\n')
  await expect(screen(hearthside)).toContainText('touch pasted')
  await page.waitForTimeout(300)
  expect(existsSync(join(hearthside.project, 'pasted'))).toBe(false)
  await page.keyboard.press('Control+c')

  await enter(hearthside, 'clear; seq 1 300000; echo all')
  await expect(screen(hearthside)).toContainText('all')
  await page.reload()
  await click(hearthside)
  await enter(hearthside, 'touch typed')
  await expect.poll(() => existsSync(join(hearthside.project, 'typed'))).toBe(true)
})

test('closing a tab shows the next one, and problems show when the terminal fills the window', async ({
  hearthside,
}) => {
  const { page } = hearthside
  writeFileSync(join(hearthside.home, '.zshrc'), 'PROMPT="%1~ $ "\ntrap "" HUP\n')
  const selected = page.getByRole('tab', { selected: true })
  for (const folder of ['one', 'two', 'three', 'four']) {
    await page.keyboard.press('Meta+Shift+j')
    await expect(selected).toHaveText('shop')
    await expect(screen(hearthside)).toContainText('shop $')
    await enter(hearthside, `mkdir ${folder} && cd ${folder}`)
    await expect(page.getByRole('tab', { name: folder })).toBeVisible()
  }
  await page.getByRole('tab', { name: 'one' }).click()
  await page.getByRole('button', { name: 'Close one' }).click()
  // This shell has to be killed, which takes a second.
  await expect(selected).toHaveText('two', { timeout: 900 })
  await page.getByRole('tab', { name: 'four' }).click()
  await page.waitForTimeout(1_500)
  await expect(selected).toHaveText('four')
  await page.getByRole('tab', { name: 'two' }).click()
  await page.keyboard.press('Control+d')
  await expect(selected).toHaveText('three')
  await page.keyboard.type('pwd')
  await expect(screen(hearthside)).toContainText('three $ pwd')

  const message = page.getByLabel('Message', { exact: true })
  await message.fill('later')
  await page.getByRole('button', { name: 'Fill the window' }).click()
  await expect(message).toBeHidden()
  await page.keyboard.press('Meta+n')
  await expect(message).toBeVisible()
  await hearthside.sidebar().getByText('New chat', { exact: true }).last().click()
  await expect(message).toBeHidden()
  rmSync(hearthside.project, { recursive: true })
  await page.keyboard.press('Meta+Shift+j')
  await expect(page.getByRole('alert')).toContainText('folder is gone')
})

test('what you ask for comes out from behind a terminal that fills the window', async ({ hearthside }) => {
  const { page } = hearthside
  const message = page.getByLabel('Message', { exact: true })
  const changes = page.getByRole('complementary', { name: 'Changes' })
  const fill = async () => {
    await page.getByRole('region', { name: 'Terminal' }).getByRole('button', { name: 'Fill the window' }).click()
    await expect(message).toBeHidden()
    await expect(page.locator('.xterm-helper-textarea')).toBeFocused()
  }
  await page.keyboard.press('Meta+j')
  await expect(screen(hearthside)).toContainText('shop $')
  await fill()
  // This chat is still empty, so it is the new one.
  await page.keyboard.press('Meta+n')
  await expect(message).toBeFocused()
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')

  await fill()
  await hearthside.sidebar().getByRole('button', { name: /hello/ }).first().click()
  await expect(message).toBeVisible()
  await fill()
  await page.keyboard.press('Meta+Shift+g')
  await expect(changes).toBeVisible()
  // It is open, but nobody sees it.
  await fill()
  await expect(changes).toBeHidden()
  await page.keyboard.press('Meta+Shift+g')
  await expect(changes).toBeVisible()
  await page.keyboard.press('Meta+Shift+g')
  await expect(changes).toBeHidden()
  await fill()
  await page.keyboard.press('Meta+Shift+f')
  const search = page.getByRole('textbox', { name: 'Search in files' })
  await expect(search).toBeFocused()
  await page.keyboard.type('needle')
  await expect(search).toHaveValue('needle')
  await expect(screen(hearthside)).not.toContainText('needle')
})

test('hiding the terminal leaves the focus in the code', async ({ hearthside }) => {
  const { app, page } = hearthside
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1700, 900))
  await hearthside.panel('Files')
  await page.getByRole('treeitem', { name: 'README.md' }).click()
  const code = page.locator('.cm-content')
  await expect(code).toBeFocused()
  await page.keyboard.press('Meta+j')
  await expect(screen(hearthside)).toContainText('shop $')
  await expect(page.getByLabel('Message', { exact: true })).toBeVisible()
  await code.click()
  await page.keyboard.press('Meta+j')
  await expect(screen(hearthside)).toBeHidden()
  await page.keyboard.type('zzz')
  await expect(code).toContainText('zzz')
})

test('a shell that starts late leaves the keyboard where the user went', async ({ hearthside }) => {
  const { page } = hearthside
  const message = page.getByLabel('Message', { exact: true })
  await page.keyboard.press('Meta+j')
  await expect(screen(hearthside)).toContainText('shop $')
  // Here the app puts the focus there itself, which says nothing about later.
  await hearthside.panel('Changes')
  await message.click()
  await page.getByRole('button', { name: 'Close Changes' }).click()
  await expect(message).toBeFocused()
  await hearthside.beforeAnswers(async () => {
    await page.getByRole('button', { name: 'New terminal' }).click()
    await message.click()
    await page.keyboard.type('half a ')
  })
  await expect(tabs(hearthside)).toHaveCount(2)
  await expect(screen(hearthside)).toContainText('shop $')
  await page.keyboard.type('thought')
  await expect(message).toHaveValue('half a thought')
})

test('a shell that starts late leaves the keyboard also where the user came back to', async ({ hearthside }) => {
  const { page } = hearthside
  const message = page.getByLabel('Message', { exact: true })
  await page.keyboard.press('Meta+j')
  await expect(screen(hearthside)).toContainText('shop $')
  await message.click()
  await hearthside.beforeAnswers(async () => {
    await page.keyboard.press('Meta+Shift+j')
    await click(hearthside)
    await message.click()
    await page.keyboard.type('half a ')
  })
  await expect(tabs(hearthside)).toHaveCount(2)
  await expect(screen(hearthside)).toContainText('shop $')
  await page.keyboard.type('thought')
  await expect(message).toHaveValue('half a thought')
})

test('what is typed before a shell is there waits at its prompt', async ({ hearthside }) => {
  const { page } = hearthside
  const message = page.getByLabel('Message', { exact: true })
  const made = (name: string) => existsSync(join(hearthside.project, name))
  await message.click()
  await hearthside.beforeAnswers(async () => {
    await page.keyboard.press('Meta+j')
    await page.keyboard.type('touch one')
    await page.keyboard.press('Enter')
  })
  await expect(screen(hearthside)).toContainText('touch one')
  await expect(page.locator('.xterm-helper-textarea')).toBeFocused()
  await expect(message).toHaveValue('')
  await page.waitForTimeout(500)
  expect(made('one')).toBe(false)
  await page.keyboard.press('Enter')
  await expect.poll(() => made('one')).toBe(true)
  await expect(hearthside.transcript()).not.toContainText('touch')

  // Nor does it go to the terminal before.
  await hearthside.beforeAnswers(async () => {
    await page.keyboard.press('Meta+Shift+j')
    await page.keyboard.type('touch two')
  })
  await expect(tabs(hearthside)).toHaveCount(2)
  await expect(screen(hearthside)).toContainText('touch two')
  await expect(screen(hearthside)).not.toContainText('touch one')
  await tabs(hearthside).first().click()
  await expect(screen(hearthside)).toContainText('touch one')
  await expect(screen(hearthside)).not.toContainText('touch two')
})

test('a terminal that is hidden or fails before it is there gives the keyboard back', async ({ hearthside }) => {
  const { page } = hearthside
  const message = page.getByLabel('Message', { exact: true })
  await message.click()
  await hearthside.beforeAnswers(async () => {
    await page.keyboard.press('Meta+j')
    await page.keyboard.type('ls')
    await page.keyboard.press('Meta+j')
    await expect(message).toBeFocused()
    await page.keyboard.type('half a ')
  })
  await page.waitForTimeout(1_000)
  await expect(page.getByRole('region', { name: 'Terminal' })).toBeHidden()
  await page.keyboard.type('thought')
  await expect(message).toHaveValue('half a thought')

  renameSync(hearthside.project, `${hearthside.project}-gone`)
  await page.keyboard.press('Meta+Shift+j')
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(message).toBeFocused()
})

test('a tall terminal never pushes the window out of sight', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.panel('Terminal')
  await expect(screen(hearthside)).toContainText('shop $')
  await hearthside.send('approve')
  await expect(page.getByRole('button', { name: 'Allow once' })).toBeVisible()
  const lines = () => page.locator('.xterm-screen').evaluate((screen) => screen.clientHeight)
  await page.getByRole('button', { name: 'Fill the window' }).click()
  await expect.poll(lines).toBeGreaterThan(500)
  await page.getByRole('button', { name: 'Overview' }).click()
  await page.keyboard.press('Meta+Shift+a')
  await expect(page.locator('.xterm-screen')).toBeVisible()
  // Before it has fitted itself to its new place, too.
  const tallest = await page.evaluate(async () => {
    const { documentElement: window } = document
    let height = 0
    for (let frame = 0; frame < 60; frame++) {
      height = Math.max(height, window.scrollHeight - window.clientHeight)
      await new Promise(requestAnimationFrame)
    }
    return height
  })
  expect(tallest).toBe(0)
  await expect.poll(lines).toBeLessThan(400)
})
