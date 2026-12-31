import { join } from 'node:path'
import { build, type InlineConfig, preview } from 'vite'
import config from '../../electron.vite.config.ts'
import { expect, type Hearthside, test } from './harness.ts'

const message = ({ page }: Hearthside) => page.getByLabel('Message', { exact: true })
const title = ({ page }: Hearthside) => page.getByRole('heading', { level: 1 })
const command = async ({ page }: Hearthside, name: string) => {
  await page.keyboard.press('Meta+k')
  await page.keyboard.type(name)
  await page.keyboard.press('Enter')
}

test('one dialog at a time, about what is behind it', async ({ hearthside }) => {
  const { page } = hearthside
  await hearthside.send('first')
  await expect(hearthside.transcript()).toContainText('Echo: first')
  await hearthside.newThread()
  await hearthside.send('second')
  await expect(hearthside.transcript()).toContainText('Echo: second')
  const dialogs = {
    'Pull requests': () => page.keyboard.press('Meta+Shift+p'),
    'Open file': () => page.keyboard.press('Meta+p'),
    'Project commands': () => command(hearthside, 'Run a project command'),
    'Follow up': () => command(hearthside, 'Follow up'),
    'Export this chat': () => command(hearthside, 'Export this chat'),
    'What I did': () => command(hearthside, 'What I did'),
    'Bring in a conversation': () => command(hearthside, 'Bring in a conversation'),
    'Pass on to': () => page.getByRole('button', { name: 'Pass on to another chat' }).last().click(),
    'Start from a ticket': () => page.keyboard.press('Meta+Shift+n'),
  }
  const open = page.locator('dialog:modal')
  for (const [name, show] of Object.entries(dialogs)) {
    await page.keyboard.press('Meta+1')
    await expect(title(hearthside)).toHaveText('second')
    await expect(message(hearthside)).toBeFocused()
    await show()
    await expect(open).toHaveAccessibleName(name)
    await page.keyboard.press('Meta+Shift+k')
    await expect(open).toHaveAccessibleName('Search all chats')
    await page.keyboard.press('Escape')
    await expect(open).toHaveCount(0)
    await expect(
      name === 'Pass on to'
        ? page.getByRole('button', { name: 'Pass on to another chat' }).last()
        : message(hearthside),
    ).toBeFocused()

    await show()
    await expect(open).toHaveAccessibleName(name)
    await page.keyboard.press('Meta+2')
    await expect(title(hearthside)).toHaveText('first')
    await expect(open).toHaveCount(0)
    await expect(message(hearthside)).toBeFocused()

    await show()
    await expect(open).toHaveAccessibleName(name)
    await page.keyboard.press('Meta+Shift+d')
    await expect(title(hearthside)).toHaveText('Overview')
    await expect(open).toHaveCount(0)
    // It isn't there again with the chat.
    await page.keyboard.press('Meta+2')
    await expect(message(hearthside)).toBeFocused()
    await expect(open).toHaveCount(0)
  }

  // Also to the chat that is shown already, and typing goes on in a new one.
  await page.keyboard.press('Meta+1')
  await page.keyboard.press('Meta+p')
  await expect(open).toHaveCount(1)
  await page.keyboard.press('Meta+1')
  await expect(open).toHaveCount(0)
  await page.keyboard.press('Meta+p')
  await expect(open).toHaveCount(1)
  await page.keyboard.press('Meta+n')
  await page.keyboard.type('typed at once')
  await expect(title(hearthside)).toHaveText('New chat')
  await expect(message(hearthside)).toHaveValue('typed at once')
})

test('a dialog stays open under `pnpm dev`, where React runs each effect twice', async ({ hearthside }) => {
  const { home } = hearthside
  await hearthside.app.close()
  const { renderer } = config as { readonly renderer: InlineConfig }
  const vite: InlineConfig = {
    ...renderer,
    configFile: false,
    logLevel: 'error',
    define: { ...renderer.define, 'process.env.NODE_ENV': '"development"' },
    build: { ...renderer.build, outDir: join(home, 'ui'), minify: false },
    preview: { host: '127.0.0.1', port: 0 },
  }
  await build(vite)
  const server = await preview(vite)
  await hearthside.launch({ ELECTRON_RENDERER_URL: server.resolvedUrls?.local[0]?.replace(/\/$/, '') ?? '' })
  const { page } = hearthside
  await expect(title(hearthside)).toHaveText('Overview')
  await page.keyboard.press('Meta+1')
  await expect(message(hearthside)).toBeFocused()
  await page.keyboard.press('Meta+k')
  // The browser says that a dialog was closed a moment later.
  await page.waitForTimeout(500)
  await expect(page.locator('dialog:modal')).toHaveCount(1)
  await page.keyboard.press('Escape')
  await expect(page.locator('dialog')).toHaveCount(0)
  await expect(message(hearthside)).toBeFocused()
  await server.close()
})
