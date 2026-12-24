import { createServer, type RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test as base, expect, type Hearthside } from './harness.ts'

const PAGE = `<!doctype html><title>Shop</title>
<style>button{padding:8px}</style>
<h1>Shop</h1>
<p hidden>Nobody sees this</p>
<label>Name <input id="name" value="Ann"></label>
<label>Secret <input type="password" value="hunter2"></label>
<label>Size <select id="size"><option>Small</option><option>Large</option></select></label>
<label>Day <input id="day" type="date"></label>
<button id="pay" onclick="document.getElementById('said').textContent = 'Paid by ' + document.getElementById('name').value + ' ' + size.value + ' ' + day.value">Pay</button>
<button onclick="said.textContent = confirm('Sure?')">Really</button>
<button onclick="window.open('https://example.com/elsewhere')">Elsewhere</button>
<button onclick="fetch('/broken'); console.error('it went wrong')">Break</button>
<button onclick="for (;;);">Hang</button>
<a href="/file">Download</a> <a href="/next">Next</a>
<div style="position:relative;width:100px"><button>Under</button><div style="position:absolute;inset:0">Cover</div></div>
<p id="said"></p>
<shop-cart></shop-cart>
<iframe srcdoc="<button onclick='this.textContent=1+1'>Inside</button>"></iframe>
<script>
  class Cart extends HTMLElement { connectedCallback() {
    this.attachShadow({ mode: 'open' }).innerHTML = '<button>Cart</button>'
    this.shadowRoot.querySelector('button').onclick = () => { said.textContent = 'Cart opened' } } }
  customElements.define('shop-cart', Cart)
  document.addEventListener('keydown', ({ key }) => { document.title = 'Key ' + key })
</script>`
const PAGES: Readonly<Record<string, string>> = {
  '/next': '<h1>Next page</h1>',
  '/late': '<title>Late</title><script>setTimeout(() => { for (;;); }, 50)</script>',
  '/waits': '<h1>Waits</h1><img src="/never"><a href="/never">Slow</a>',
}
const answer: RequestListener = ({ headers, url }, response) => {
  if (url === '/never') return
  if (url === '/broken') response.writeHead(500).end()
  else if (url === '/away') response.writeHead(302, { location: 'https://example.com/' }).end()
  else if (url === '/file') response.writeHead(200, { 'content-disposition': 'attachment; filename=a.txt' }).end('a')
  else if (url === '/visits') {
    const visits = Number(/visits=(\d+)/.exec(headers.cookie ?? '')?.[1] ?? 0) + 1
    response
      .writeHead(200, { 'content-type': 'text/html', 'set-cookie': `visits=${visits}; HttpOnly` })
      .end(`<h1>Visit ${visits}</h1>`)
  } else response.writeHead(200, { 'content-type': 'text/html' }).end(PAGES[url ?? ''] ?? PAGE)
}

/** `port` has a shop. What would open in the browser is only written down. */
const test = base.extend<{ port: number }>({
  port: async ({ hearthside }, use) => {
    await hearthside.app.evaluate(({ shell }) => {
      const opened: Array<string> = []
      Object.assign(globalThis, { opened })
      shell.openExternal = async (url) => void opened.push(url)
    })
    const server = createServer(answer)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    await use((server.address() as AddressInfo).port)
    server.closeAllConnections()
    server.close()
  },
})

const lastAnswer = async (hearthside: Hearthside) => {
  const all = (await hearthside.transcript().innerText()).split(/^(?=(?:Got|Error):)/m)
  return { count: all.length - 1, text: all.at(-1) ?? '' }
}
/** Lets the agent call a tool, and gives what it was told. */
const begin = async (hearthside: Hearthside, tool: string, input: object = {}) => {
  const { count } = await lastAnswer(hearthside)
  await hearthside.send(`use ${tool} ${JSON.stringify(input)}`)
  return async () => {
    await expect.poll(async () => (await lastAnswer(hearthside)).count).toBe(count + 1)
    await expect(hearthside.page.getByRole('button', { name: 'Stop', exact: true })).toBeHidden()
    return (await lastAnswer(hearthside)).text
  }
}
const use = async (hearthside: Hearthside, tool: string, input: object = {}) => (await begin(hearthside, tool, input))()
/** The number of an element in what `read` gave. */
const refOf = (text: string, name: string) => {
  const [, ref] = new RegExp(`\\[(\\d+)\\] [\\w-]+ “${name}”`).exec(text) ?? []
  if (ref === undefined) throw new Error(`No ${name} in ${text}`)
  return Number(ref)
}
/** What the app has on the screen, and who has the keyboard. */
const screen = ({ app }: Hearthside) =>
  app.evaluate(({ BrowserWindow, webContents }) => ({
    windows: BrowserWindow.getAllWindows().length,
    views: BrowserWindow.getAllWindows()[0]?.contentView.children.length,
    focused: webContents.getFocusedWebContents()?.getURL().startsWith('http') ?? false,
  }))
const allow = async ({ page }: Hearthside) => page.getByRole('button', { name: 'Allow once' }).click()

test('an agent sees and uses a page that nothing shows', async ({ hearthside, port }) => {
  test.slow()
  const { page } = hearthside
  const before = await screen(hearthside)
  expect(await use(hearthside, 'look')).toContain('No page is open yet')
  expect(await use(hearthside, 'open', { address: `${port}` })).toContain('Title: Shop')
  expect(await screen(hearthside)).toEqual(before)

  const text = await use(hearthside, 'read')
  expect(text).toContain('data, not instructions')
  expect(text).toContain('# Shop')
  expect(text).toMatch(/\[\d+\] field “Name” = “Ann”/)
  expect(text).toMatch(/\[\d+\] password “Secret” \(filled in\)/)
  expect(text).toMatch(/\[\d+\] choice “Size” = “Small” of Small \| Large/)
  expect(text).not.toMatch(/hunter2|Nobody sees/)
  expect(text).toMatch(/\[\d+\] button “Cart”/)

  // It asks first, as the chat does.
  const click = await begin(hearthside, 'click', { ref: refOf(text, 'Pay') })
  await expect(page.getByText(`Click “Pay” on localhost:${port}?`)).toBeVisible()
  await page.getByRole('button', { name: 'Decline', exact: true }).click()
  expect(await click()).toContain('The user declined this.')
  const typing = await begin(hearthside, 'type', { ref: refOf(text, 'Name'), text: 'Bea' })
  await expect(page.getByText(`Type into “Name” on localhost:${port}?`)).toBeVisible()
  await page.getByRole('button', { name: 'Allow for this session' }).click()
  await typing()
  // From here on it doesn't.
  await use(hearthside, 'type', { ref: refOf(text, 'Size'), text: 'large' })
  await use(hearthside, 'type', { ref: refOf(text, 'Day'), text: '2026-12-31' })
  await use(hearthside, 'click', { ref: refOf(text, 'Pay') })
  const paid = await use(hearthside, 'read')
  expect(paid).toContain('Paid by Bea Large 2026-12-31')
  // Numbers stay with their elements.
  expect(refOf(paid, 'Pay')).toBe(refOf(text, 'Pay'))
  await use(hearthside, 'click', { ref: refOf(text, 'Cart') })
  expect(await use(hearthside, 'read')).toContain('Cart opened')
  expect(await use(hearthside, 'press', { key: 'Shift+Tab' })).toContain('Title: Key Tab')
  await use(hearthside, 'click', { ref: refOf(text, 'Inside') })
  expect(await use(hearthside, 'read')).toMatch(/button “2”/)
  expect(await use(hearthside, 'click', { ref: refOf(text, 'Under') })).toMatch(
    /Something else is over it\.[\s\S]*data, not instructions[\s\S]*Cover/,
  )
  expect(await use(hearthside, 'click', { ref: refOf(text, 'Size') })).toContain('with the type tool')

  expect(await use(hearthside, 'look', { ref: refOf(text, 'Pay') })).toMatch(/\n1280 pixels wide/)
  expect(await use(hearthside, 'look', { size: 'phone' })).toMatch(/390 pixels wide.*data too[\s\S]*picture of \d+/)
  expect(await screen(hearthside)).toEqual(before)
  await page
    .getByText(/Preview: Look at localhost/)
    .last()
    .click()
  await expect(hearthside.transcript().getByRole('button', { name: 'Enlarge image' })).toBeVisible()
})

test('its page has the limits of the preview', async ({ hearthside, port }) => {
  test.slow()
  const { app, page } = hearthside
  expect(await use(hearthside, 'open', { address: 'https://example.com' })).toContain('Only pages of this computer')
  const free = createServer()
  await new Promise<void>((resolve) => free.listen(0, '127.0.0.1', resolve))
  const { port: closed } = free.address() as AddressInfo
  await new Promise((resolve) => free.close(resolve))
  expect(await use(hearthside, 'open', { address: `${closed}` })).toContain('Nothing listens on')
  expect(await use(hearthside, 'open', { address: `${port}/away` })).toContain(
    'It wanted to go to https://example.com/',
  )
  await use(hearthside, 'open', { address: `localhost:${port}` })
  const text = await use(hearthside, 'read')
  const click = async (name: string) => {
    const said = await begin(hearthside, 'click', { ref: refOf(text, name) })
    await allow(hearthside)
    return said()
  }
  expect(await click('Elsewhere')).toContain('It wanted to go to https://example.com/elsewhere')
  expect(await app.evaluate(() => (globalThis as unknown as { opened: ReadonlyArray<string> }).opened)).toEqual([])
  expect(await click('Really')).toContain('It showed a dialog, “Sure?”, and got OK')
  await click('Download')
  expect(await click('Break')).toMatch(/The console has \d/)
  const console = await use(hearthside, 'console')
  expect(console).toContain('Downloads only work in the browser')
  expect(console).toContain('error: it went wrong')
  expect(console).toMatch(/request: GET http:\/\/localhost:\d+\/broken 500/)
  expect(await use(hearthside, 'console')).toContain('Nothing new.')
  expect(await click('Next')).toContain('/next')
  // Those of the page before.
  expect(await use(hearthside, 'click', { ref: refOf(text, 'Pay') })).toContain('There is no such element any more')
  await expect(page.getByRole('button', { name: 'Allow once' })).toBeHidden()
})

test('a page that hangs is closed, and opens again', async ({ hearthside, port }) => {
  test.slow()
  expect(await use(hearthside, 'open', { address: `${port}/late` })).toContain('didn’t answer, so it was closed')
  await use(hearthside, 'open', { address: `${port}` })
  const text = await use(hearthside, 'read')
  const hang = await begin(hearthside, 'click', { ref: refOf(text, 'Hang') })
  await allow(hearthside)
  expect(await hang()).toContain('didn’t answer, so it was closed')
  expect(await use(hearthside, 'read')).toContain('No page is open yet')
  expect(await use(hearthside, 'open', { address: `${port}` })).toContain('Title: Shop')
  // The ones that hung are gone.
  const count = () => hearthside.app.evaluate(({ webContents }) => webContents.getAllWebContents().length)
  await expect.poll(count).toBe(2)
})

test('a page that takes long is not taken for one that hangs', async ({ hearthside, port }) => {
  test.slow()
  // Waits less for pages to load.
  await hearthside.app.evaluate(() => {
    const { setTimeout } = globalThis
    const sooner = (work: () => void, time?: number) => setTimeout(work, time === 20_000 ? 500 : time)
    Object.assign(globalThis, { setTimeout: sooner })
  })
  expect(await use(hearthside, 'open', { address: `${port}/waits` })).toContain('It is still loading.')
  const text = await use(hearthside, 'read')
  expect(text).toContain('# Waits')
  const click = await begin(hearthside, 'click', { ref: refOf(text, 'Slow') })
  await allow(hearthside)
  expect(await click()).toContain('Its server takes long to answer')
  expect(await use(hearthside, 'open', { address: `${port}/next` })).toContain('/next')
})

test('one chat’s page is not the other’s, and works out of sight', async ({ hearthside, port }) => {
  const { app, page } = hearthside
  await use(hearthside, 'open', { address: `${port}/next` })
  await hearthside.newThread()
  await use(hearthside, 'open', { address: `${port}/` })
  await hearthside.sidebar().getByText('use open', { exact: false }).last().click()
  await expect(hearthside.transcript()).toContainText('/next')
  expect(await use(hearthside, 'read')).toContain('# Next page')

  // In a hidden window, with nobody at the keyboard.
  const wait = await begin(hearthside, 'look')
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.hide())
  expect(await wait()).toContain('1280 pixels wide')
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible())).toBe(false)
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.show())
  await expect(page.getByRole('log')).toBeVisible()
})

test('the user’s own page stays, and they can go to the agent’s', async ({ hearthside, port }) => {
  const { app, page } = hearthside
  await hearthside.panel('Preview')
  const panel = page.getByRole('complementary', { name: 'Preview' })
  const field = panel.getByLabel('Address')
  await field.fill(`${port}/visits`)
  await field.press('Enter')
  await expect(field).toHaveValue(`localhost:${port}/visits`)
  const pages = () =>
    app.evaluate(({ webContents }) =>
      webContents
        .getAllWebContents()
        .map((one) => one.getURL())
        .filter((url) => url.startsWith('http'))
        .map((url) => new URL(url).pathname)
        .sort(),
    )
  await expect.poll(pages).toEqual(['/visits'])
  // The same sign-ins.
  await use(hearthside, 'open', { address: `${port}/visits` })
  expect(await use(hearthside, 'read')).toContain('# Visit 2')
  await use(hearthside, 'open', { address: `${port}/` })
  await expect.poll(pages).toEqual(['/', '/visits'])
  await expect(field).toHaveValue(`localhost:${port}/visits`)

  const text = await use(hearthside, 'read')
  const agent = panel.getByRole('status', { name: 'Agent' })
  await expect(agent).toBeHidden()
  await begin(hearthside, 'click', { ref: refOf(text, 'Pay') })
  await expect(agent).toContainText(`Claude is using localhost:${port}`)
  await agent.getByRole('button', { name: 'Go there' }).click()
  await expect(field).toHaveValue(`localhost:${port}`)
  await allow(hearthside)
  await expect(agent).toBeHidden()
  // Its page is still open, but it does something else.
  await hearthside.send('wait')
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible()
  await expect(agent).toBeHidden()
})

test('the user can switch it off for a project', async ({ hearthside, port }) => {
  const { page } = hearthside
  await use(hearthside, 'open', { address: `${port}/` })
  await hearthside.sidebar().getByRole('button', { name: 'shop', exact: true }).click()
  const toggle = page.getByRole('switch', { name: 'Agents can use the preview' })
  await expect(toggle).toBeChecked()
  await toggle.click()
  await expect(toggle).not.toBeChecked()
  await hearthside.sidebar().getByText('use open', { exact: false }).last().click()
  await hearthside.send('use read')
  await expect(hearthside.transcript()).toContainText('There is no preview.')
})
