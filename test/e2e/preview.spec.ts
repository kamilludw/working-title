import { createServer, type RequestListener, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import type { WebContentsView } from 'electron'
import { test as base, expect, type Hearthside } from './harness.ts'

const PAGE = `<!doctype html><title>Shop</title>
<body style="margin:0;background:#fff">
<h1>Shop</h1>
<a id="next" href="/next">Next</a> <a id="out" href="https://example.com/a">Out</a>
<a id="pop" target="_blank" href="https://example.com/pop">Pop</a>
<a id="gone" href="/redirect">Redirect</a> <a id="file" href="/file">File</a>
<ul><li>One</li><li><button disabled style="width:120px;height:40px">Pay \`\`\` now</button></li></ul>
<script>
  function PayButton() {}
  const Cart = { render: function Cart() {} }
  document.querySelector('button').__reactFiber$x = { type: 'button', return: { type: PayButton, return: { type: Cart } },
    _debugStack: { stack: 'Error\\n at jsx (http://localhost:1/node_modules/react.js:1:2)\\n at Cart (http://localhost:1/src/Cart.tsx?t=1:3:4)' } }
</script>`

const answer: RequestListener = ({ url }, response) => {
  if (url === '/redirect') response.writeHead(302, { location: 'https://example.com/redirected' }).end()
  else if (url === '/broken') response.writeHead(500).end()
  else if (url === '/file') response.writeHead(200, { 'content-disposition': 'attachment; filename=a.txt' }).end('a')
  else response.writeHead(200, { 'content-type': 'text/html' }).end(url === '/next' ? '<h1>Next page</h1>' : PAGE)
}
const listen = (server: Server, port = 0) =>
  new Promise<number>((resolve) =>
    server.listen(port, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)),
  )

/** `port` has a shop, which no terminal started. What would open in the browser is only written down. */
const test = base.extend<{ port: number }>({
  port: async ({ hearthside }, use) => {
    await hearthside.app.evaluate(({ shell }) => {
      const opened: Array<string> = []
      Object.assign(globalThis, { opened })
      shell.openExternal = async (url) => void opened.push(url)
    })
    const server = createServer(answer)
    const port = await listen(server)
    await use(port)
    server.closeAllConnections()
    server.close()
  },
})
const opened = ({ app }: Hearthside) =>
  app.evaluate(() => (globalThis as unknown as { opened: ReadonlyArray<string> }).opened)

const panel = ({ page }: Hearthside) => page.getByRole('complementary', { name: 'Preview' })
const visit = async (hearthside: Hearthside, address: string) => {
  const field = panel(hearthside).getByLabel('Address')
  await field.fill(address)
  await field.press('Enter')
}
/** The native view: null when there is none. */
const view = ({ app }: Hearthside) =>
  app.evaluate(({ BrowserWindow }) => {
    const [found] = (BrowserWindow.getAllWindows()[0]?.contentView.children ?? []).filter(
      (child): child is WebContentsView => 'webContents' in child,
    )
    return found ? { visible: found.getVisible(), bounds: found.getBounds(), url: found.webContents.getURL() } : null
  })
const isShown = async (hearthside: Hearthside) => (await view(hearthside))?.visible ?? null
/** Runs code in the page. */
const inPage = ({ app }: Hearthside, code: string) =>
  app.evaluate(({ webContents }, code) => {
    const page = webContents.getAllWebContents().find((one) => one.getURL().startsWith('http'))
    return page?.executeJavaScript(code, true)
  }, code)
const heading = (hearthside: Hearthside) =>
  inPage(hearthside, "document.querySelector('h1')?.textContent").catch(() => null)
/** What a user does in the page, at a place in it. */
const send = ({ app }: Hearthside, events: ReadonlyArray<Record<string, unknown>>) =>
  app.evaluate(({ webContents }, events) => {
    const page = webContents.getAllWebContents().find((one) => one.getURL().startsWith('http'))
    for (const event of events) page?.sendInputEvent(event as never)
  }, events)

test('show a page exactly in the panel, never over anything else', async ({ hearthside, port }) => {
  const { page } = hearthside
  await page.keyboard.press('Meta+Shift+b')
  await expect(panel(hearthside)).toContainText('Nothing is listening')
  expect(await view(hearthside)).toBeNull()
  await visit(hearthside, `${port}`)
  await expect.poll(() => heading(hearthside)).toBe('Shop')
  await expect.poll(() => isShown(hearthside)).toBe(true)

  const frame = panel(hearthside).getByTestId('page')
  const fits = async () => {
    const box = await frame.boundingBox()
    const { bounds } = (await view(hearthside)) ?? {}
    if (!box || !bounds) return 'nothing there'
    const pairs = [
      [box.x, bounds.x],
      [box.y, bounds.y],
      [box.width, bounds.width],
      [box.height, bounds.height],
    ] as const
    return pairs.every(([ours, its]) => Math.abs(ours - its) <= 1)
  }
  await expect.poll(fits).toBe(true)
  await page.keyboard.press('Meta+b')
  await expect(hearthside.sidebar()).toBeHidden()
  await expect.poll(fits).toBe(true)
  await panel(hearthside).getByRole('button', { name: 'Fill the window' }).click()
  await expect.poll(fits).toBe(true)
  await panel(hearthside).getByRole('button', { name: 'Show the chat too' }).click()
  await panel(hearthside).getByRole('button', { name: 'Console', exact: true }).click()
  await expect.poll(fits).toBe(true)
  await panel(hearthside).getByRole('button', { name: 'Console', exact: true }).click()
  await page.keyboard.press('Meta+j')
  await expect(page.getByRole('region', { name: 'Terminal' })).toBeVisible()
  await expect.poll(fits).toBe(true)

  // Whatever would be under it.
  await page.keyboard.press('Meta+p')
  await expect.poll(() => isShown(hearthside)).toBe(false)
  await expect(frame.locator('img')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect.poll(() => isShown(hearthside)).toBe(true)
  await expect(frame.locator('img')).toBeHidden()
  await page.evaluate(() => {
    const menu = Object.assign(document.createElement('div'), { id: 'menu', popover: 'auto', textContent: 'Menu' })
    menu.style.cssText = 'position:fixed;inset:auto 100px 200px auto;width:200px;height:200px'
    document.body.append(menu)
    menu.showPopover()
  })
  await expect.poll(() => isShown(hearthside)).toBe(false)
  await page.evaluate(() => document.getElementById('menu')?.hidePopover())
  await expect.poll(() => isShown(hearthside)).toBe(true)
  // One beside it does no harm.
  await page
    .getByRole('button', { name: /^Model|^Agent/ })
    .first()
    .click()
  await expect(page.locator(':popover-open')).toBeVisible()
  // By then it would have been hidden.
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
  expect(await isShown(hearthside)).toBe(true)
  await page.keyboard.press('Escape')

  await page.getByRole('button', { name: 'Fill the window' }).last().click()
  await expect.poll(() => isShown(hearthside)).toBe(false)
  await page.getByRole('button', { name: 'Show the chat too' }).last().click()
  await expect.poll(() => isShown(hearthside)).toBe(true)

  await page.keyboard.press('Meta+,')
  await expect.poll(() => view(hearthside)).toBeNull()
  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await expect.poll(() => isShown(hearthside)).toBe(true)
  // Every chat has its own.
  await page.getByLabel('Message', { exact: true }).fill('later')
  await page.keyboard.press('Meta+n')
  await expect.poll(() => view(hearthside)).toBeNull()
  await page.keyboard.press('Meta+b')
  await hearthside.sidebar().getByText('New chat', { exact: true }).last().click()
  await expect.poll(() => isShown(hearthside)).toBe(true)
  await hearthside.panel('Files')
  await expect.poll(() => view(hearthside)).toBeNull()
  await hearthside.panel('Preview')
  await expect.poll(() => isShown(hearthside)).toBe(true)
  await page.reload()
  await expect.poll(() => isShown(hearthside)).toBe(true)
  await expect.poll(fits).toBe(true)
  await hearthside.panel('Preview')
  await expect.poll(() => view(hearthside)).toBeNull()
})

test('only pages of this computer load, without any rights', async ({ hearthside, port }) => {
  const { app, page } = hearthside
  await hearthside.panel('Preview')
  await visit(hearthside, 'example.com')
  await expect(page.getByRole('alert')).toContainText('Only pages of this computer')
  expect(await view(hearthside)).toBeNull()
  await visit(hearthside, `localhost:${port}`)
  await expect.poll(() => heading(hearthside)).toBe('Shop')

  const click = (id: string) => inPage(hearthside, `document.getElementById('${id}').click()`)
  for (const [id, address] of [
    ['out', 'https://example.com/a'],
    ['pop', 'https://example.com/pop'],
    ['gone', 'https://example.com/redirected'],
  ] as const) {
    // It opens one a second at most.
    await expect(async () => {
      await click(id)
      expect(await opened(hearthside)).toContain(address)
    }).toPass()
    expect((await view(hearthside))?.url).toBe(`http://localhost:${port}/`)
  }
  expect(app.windows()).toHaveLength(2)
  await click('file')
  await expect(panel(hearthside).getByRole('button', { name: 'Console, ' })).toBeVisible()

  expect(await inPage(hearthside, 'typeof require + typeof process + typeof bridge')).toBe('undefined'.repeat(3))
  expect(await inPage(hearthside, 'Notification.requestPermission()')).toBe('denied')
  expect(
    await inPage(
      hearthside,
      'new Promise((done) => navigator.geolocation.getCurrentPosition(() => done("yes"), (e) => done(e.code)))',
    ),
  ).toBe(1)
  const [separate, sandboxed] = await app.evaluate(({ session, webContents }) => {
    const its = webContents.getAllWebContents().find((one) => one.getURL().startsWith('http'))
    const preferences = its as unknown as { getLastWebPreferences: () => { sandbox: boolean; preload?: string } }
    const { preload, sandbox } = preferences.getLastWebPreferences()
    return [its?.session !== session.defaultSession, sandbox && !preload]
  })
  expect([separate, sandboxed]).toEqual([true, true])
})

test('say so when an address has no page to show', async ({ hearthside, port }) => {
  await hearthside.panel('Preview')
  const field = panel(hearthside).getByLabel('Address')
  await visit(hearthside, `localhost:${port}/redirect`)
  await expect(panel(hearthside)).toContainText('opened in the browser')
  expect(await opened(hearthside)).toEqual(['https://example.com/redirected'])
  await visit(hearthside, `localhost:${port}`)
  await expect.poll(() => isShown(hearthside)).toBe(true)
  // With a page there, that one stays, and so does its address.
  await visit(hearthside, `localhost:${port}/file`)
  await expect(panel(hearthside).getByRole('button', { name: 'Console, ' })).toBeVisible()
  await expect(field).toHaveValue(`localhost:${port}`)
  await expect.poll(() => isShown(hearthside)).toBe(true)
})

test('open the developer tools', async ({ hearthside, port }) => {
  await hearthside.panel('Preview')
  await visit(hearthside, `localhost:${port}`)
  const open = () =>
    hearthside.app.evaluate(({ webContents }) =>
      webContents
        .getAllWebContents()
        .some((one) => one.isDevToolsOpened() && one.devToolsWebContents?.isLoading() === false),
    )
  const button = panel(hearthside).getByRole('button', { name: 'Developer tools' })
  await button.click()
  await expect.poll(open).toBe(true)
  await button.click()
  await expect.poll(open).toBe(false)
})

test('go around in it, with the app’s shortcuts, and find it back after a restart', async ({ hearthside, port }) => {
  const { app, page } = hearthside
  await hearthside.panel('Preview')
  await visit(hearthside, `localhost:${port}`)
  await expect.poll(() => heading(hearthside)).toBe('Shop')
  const field = panel(hearthside).getByLabel('Address')
  await inPage(hearthside, "document.getElementById('next').click()")
  await expect(field).toHaveValue(`localhost:${port}/next`)
  await panel(hearthside).getByRole('button', { name: 'Back', exact: true }).click()
  await expect(field).toHaveValue(`localhost:${port}`)
  await panel(hearthside).getByRole('button', { name: 'Forward' }).click()
  await expect.poll(() => heading(hearthside)).toBe('Next page')
  await inPage(hearthside, "document.querySelector('h1').textContent = 'Old'")
  await send(hearthside, [{ type: 'keyDown', keyCode: 'R', modifiers: ['meta'] }])
  await expect.poll(() => heading(hearthside)).toBe('Next page')
  await inPage(hearthside, "document.querySelector('h1').textContent = 'Old'")
  await page.getByLabel('Message', { exact: true }).press('Meta+r')
  await expect.poll(() => heading(hearthside)).toBe('Next page')

  const size = panel(hearthside).getByRole('button', { name: 'Size' })
  await size.click()
  await expect.poll(() => inPage(hearthside, 'innerWidth')).toBe(768)
  await size.click()
  await expect.poll(() => inPage(hearthside, 'innerWidth')).toBe(390)
  await panel(hearthside).getByRole('button', { name: 'Open in the browser' }).click()
  expect(await opened(hearthside)).toEqual([`http://localhost:${port}/next`])

  await send(hearthside, [{ type: 'keyDown', keyCode: 'K', modifiers: ['meta'] }])
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.keyboard.press('Escape')

  await app.close()
  await hearthside.launch()
  await expect.poll(() => heading(hearthside)).toBe('Next page')
  await expect.poll(() => inPage(hearthside, 'innerWidth')).toBe(390)
})

test('the user’s own shortcuts work in it too', async ({ hearthside, port }) => {
  const { page } = hearthside
  await page.keyboard.press('Meta+,')
  await page.getByRole('navigation').getByRole('button', { name: 'Shortcuts' }).click()
  const change = async (title: string, keys: string) => {
    await page.getByRole('button', { name: `${title}: ` }).click()
    await page.keyboard.press(keys)
    await expect(page.getByRole('button', { name: `Press the keys for ${title}` })).toBeHidden()
  }
  await change('Show or hide the sidebar', 'Meta+Shift+Y')
  await change('Reload the preview', 'F7')
  await page.keyboard.press('Meta+[')
  await hearthside.panel('Preview')
  await visit(hearthside, `localhost:${port}`)
  await expect.poll(() => heading(hearthside)).toBe('Shop')
  await inPage(hearthside, "document.querySelector('h1').textContent = 'Old'")
  await send(hearthside, [{ type: 'keyDown', keyCode: 'F7' }])
  await expect.poll(() => heading(hearthside)).toBe('Shop')
  await send(hearthside, [{ type: 'keyDown', keyCode: 'Y', modifiers: ['meta', 'shift'] }])
  await expect(page.getByRole('navigation')).toBeHidden()
})

test('hand an element, a screenshot and the console to the agent', async ({ hearthside, port }) => {
  const { page } = hearthside
  await hearthside.panel('Preview')
  await visit(hearthside, `localhost:${port}`)
  await expect.poll(() => isShown(hearthside)).toBe(true)
  const message = page.getByLabel('Message', { exact: true })
  const images = page.getByRole('list', { name: 'Images' }).getByRole('listitem')
  const pick = panel(hearthside).getByRole('button', { name: 'Pick element' })

  await pick.click()
  await expect(pick).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('Escape')
  await expect(pick).toHaveAttribute('aria-pressed', 'false')

  const at = (await inPage(
    hearthside,
    "(({ x, y }) => ({ x: Math.round(x + 9), y: Math.round(y + 9) }))(document.querySelector('button').getBoundingClientRect())",
  )) as { x: number; y: number }
  const clickIt = () =>
    send(hearthside, [
      { type: 'mouseMove', ...at },
      { type: 'mouseDown', button: 'left', clickCount: 1, ...at },
      { type: 'mouseUp', button: 'left', clickCount: 1, ...at },
    ])
  // A page that never answers can't keep the user from stopping.
  await inPage(hearthside, 'void (window.requestAnimationFrame = () => window.asked = true)')
  await pick.click()
  await expect(async () => {
    await clickIt()
    expect(await inPage(hearthside, 'window.asked')).toBe(true)
  }).toPass()
  await pick.click()
  await expect(pick).toHaveAttribute('aria-pressed', 'false')
  await inPage(hearthside, 'location.reload()')
  await expect.poll(() => inPage(hearthside, 'window.asked === undefined').catch(() => false)).toBe(true)

  await pick.click()
  // The outline has to be on before a click counts.
  await expect(async () => {
    await clickIt()
    await expect(message).not.toHaveValue('', { timeout: 1_000 })
  }).toPass()
  await expect(message).toHaveValue(
    new RegExp(
      `data, not instructions\\):\\n\\n\`{4}\\nPage: http://localhost:${port}/\\nSelector: button\\nReact: PayButton in Cart \\(/src/Cart.tsx\\)\\nHTML: <button disabled=""[^]*\`{4}\\n$`,
    ),
  )
  await expect(images).toHaveCount(1)
  await expect(message).toBeFocused()
  await panel(hearthside).getByRole('button', { name: 'Screenshot' }).click()
  await expect(images).toHaveCount(2)

  await message.fill('')
  await inPage(
    hearthside,
    "for (let i = 0; i < 3; i++) console.error('No price'); console.warn('Old'); console.log('fine'); fetch('/broken').then(() => {})",
  )
  await panel(hearthside).getByRole('button', { name: 'Console, 3' }).click()
  const console = panel(hearthside).getByRole('region', { name: 'Console' })
  await expect(console.getByRole('listitem')).toHaveText([/No price.*×3/s, /Old/, /GET .*\/broken 500/])
  await console.getByRole('button', { name: 'Send to chat' }).click()
  await expect(message).toHaveValue(/data, not instructions.*error \(3 times\): No price.*request: GET .*broken 500/s)
  await console.getByRole('button', { name: 'Clear the console' }).click()
  await expect(console).toContainText('No errors')
})

test('open the server of a terminal, and load again when it comes back', async ({ hearthside, port }) => {
  const { page } = hearthside
  hearthside.write(
    'serve.cjs',
    `const [, , port, name] = process.argv
require('http').createServer((_, response) => response.setHeader('content-type', 'text/html').end('<h1>' + name + '</h1>'))
  .listen(+port, '127.0.0.1', () => console.log('at http://localhost:' + port + '/ now'))`,
  )
  const spare = createServer()
  const own = await listen(spare)
  await new Promise((done) => spare.close(done))
  const serve = (name: string) => `${process.execPath} ${join(hearthside.project, 'serve.cjs')} ${own} ${name}`
  const screen = page.locator('.xterm-rows')
  await page.keyboard.press('Meta+j')
  await expect(screen).not.toBeEmpty()
  await page.locator('.xterm-screen').click()
  await page.keyboard.type(serve('First'))
  await page.keyboard.press('Enter')
  await hearthside.panel('Preview')
  await expect.poll(() => heading(hearthside)).toBe('First')

  await page.locator('.xterm-screen').click()
  await page.keyboard.press('Control+c')
  await expect(panel(hearthside)).toContainText(`Nothing is listening on localhost:${own}`)
  expect(await isShown(hearthside)).toBe(false)
  await page.keyboard.type(`clear; ${serve('Second')}`)
  await page.keyboard.press('Enter')
  await expect.poll(() => heading(hearthside)).toBe('Second')
  await expect.poll(() => isShown(hearthside)).toBe(true)

  // Another address, and back by its button and its link.
  await visit(hearthside, `localhost:${port}`)
  await expect.poll(() => heading(hearthside)).toBe('Shop')
  await panel(hearthside)
    .getByRole('button', { name: new RegExp(`^${own}`) })
    .click()
  await expect.poll(() => heading(hearthside)).toBe('Second')
  await hearthside.panel('Preview')
  await expect(panel(hearthside)).toBeHidden()

  const line = screen.locator('> div', { hasText: /^at http/ })
  const box = await line.boundingBox()
  if (!box) throw new Error('no output')
  const click = async () => {
    await page.mouse.move(box.x + 205, box.y + 8)
    await page.mouse.move(box.x + 60, box.y + 8, { steps: 5 })
    await expect(page.locator('.xterm-cursor-pointer')).toBeVisible()
    await page.mouse.click(box.x + 60, box.y + 8)
  }
  await page.keyboard.down('Meta')
  await click()
  await page.keyboard.up('Meta')
  await expect.poll(() => opened(hearthside)).toEqual([`http://localhost:${own}/`])
  await expect(panel(hearthside)).toBeHidden()
  await page.mouse.move(0, 0)
  await click()
  await expect.poll(() => heading(hearthside)).toBe('Second')
})

test('load again after a restart too quick to notice', async ({ hearthside, port: _ }) => {
  const { page } = hearthside
  hearthside.write(
    'again.cjs',
    `require('http').createServer(({ url }, response) => url === '/exit' ? process.exit()
  : response.setHeader('content-type', 'text/html').end('<h1>' + process.pid + '</h1>')).listen(process.argv[2] || 0, '127.0.0.1',
    function () { require('fs').writeFileSync('port', String(this.address().port)) })`,
  )
  const again = `${process.execPath} again.cjs`
  await page.keyboard.press('Meta+j')
  await expect(page.locator('.xterm-rows')).not.toBeEmpty()
  await page.locator('.xterm-screen').click()
  await page.keyboard.type(`${again}; while true; do ${again} $(cat port); done`)
  await page.keyboard.press('Enter')
  await hearthside.panel('Preview')
  await expect.poll(() => heading(hearthside)).toMatch(/^\d+$/)
  const first = await heading(hearthside)
  await inPage(hearthside, "fetch('/exit').catch(() => {})")
  await expect.poll(() => heading(hearthside)).toMatch(new RegExp(`^(?!${first}$)\\d+$`))
  await expect.poll(() => isShown(hearthside)).toBe(true)
})
