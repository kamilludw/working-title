import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { _electron, test as base, type ElectronApplication, expect, type Locator, type Page } from '@playwright/test'

/** The models that the fake agents have at first. */
export const [OPUS, SOL] = ['Opus 5.6', 'GPT-6-Sol']

/** Hearthside with the fake agent, on a home folder and a project folder of its own. */
export class Hearthside {
  app!: ElectronApplication
  page!: Page
  /** The home folder. */
  readonly home: string
  /** The project: a git repository with one commit, on `main`. */
  readonly project: string
  constructor(home: string, project: string) {
    this.home = home
    this.project = project
  }

  async launch(env: Record<string, string> = {}) {
    const { ELECTRON_RUN_AS_NODE: _, ...own } = process.env as Record<string, string>
    this.app = await _electron.launch({
      args: ['-r', join(import.meta.dirname, 'keepTray.cjs'), '.', `--user-data-dir=${join(this.home, 'data')}`],
      env: { ...own, HOME: this.home, HEARTHSIDE_DRIVER: 'fake', ...env },
    })
    this.page = await this.app.firstWindow()
  }
  async restart() {
    await this.app.close()
    await this.launch()
  }
  /** Ends it without a chance to save anything, and starts it again. `meanwhile`: before that. */
  async crash(meanwhile = () => {}) {
    const running = this.app.process()
    const gone = once(running, 'exit')
    running.kill('SIGKILL')
    await gone
    meanwhile()
    await this.launch()
  }
  git(...args: ReadonlyArray<string>) {
    return execFileSync('git', args, { cwd: this.project, encoding: 'utf8' }).trim()
  }
  write(path: string, text: string) {
    mkdirSync(dirname(join(this.project, path)), { recursive: true })
    writeFileSync(join(this.project, path), text)
  }
  /** What the next native dialogs answer: the button's number. */
  async answer(response: number) {
    await this.app.evaluate(({ dialog }, response) => {
      Object.assign(globalThis, { asked: false })
      dialog.showMessageBox = async () => {
        Object.assign(globalThis, { asked: true })
        return { response, checkboxChecked: false }
      }
    }, response)
  }
  /** Shows a row of the project's page that holds nothing yet. */
  async openRow(name: string) {
    const empty = this.page.getByRole('definition').filter({ hasText: 'Click one to see what it is for.' })
    await empty.getByRole('button', { name, exact: true }).click()
  }
  /** Until one of them was there. */
  async asked() {
    await expect.poll(() => this.app.evaluate(() => (globalThis as { asked?: boolean }).asked)).toBe(true)
  }
  async addProject() {
    await this.app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] })
      dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false })
    }, this.project)
    await this.page.getByRole('button', { name: 'Add project' }).click()
    // It starts with a chat, or a second one would be made meanwhile.
    await expect(this.page.getByRole('heading', { level: 1, name: 'New chat' })).toBeVisible()
  }
  async newThread() {
    await this.sidebar().getByRole('button', { name: 'New chat in' }).click()
    await expect(this.page.getByRole('heading', { level: 1, name: 'New chat' })).toBeVisible()
    // It takes the focus a moment later, also from what a test has just given it to.
    await expect(this.page.getByLabel('Message', { exact: true })).toBeFocused()
  }
  async send(text: string) {
    await this.page.getByLabel('Message', { exact: true }).fill(text)
    await this.page.getByLabel('Message', { exact: true }).press('Enter')
  }
  /** Asks a new chat's model and the other agent, or whatever was compared last. */
  async compare(text: string) {
    await this.page.getByLabel('Message', { exact: true }).fill(text)
    await this.page.getByRole('button', { name: 'Compare models…' }).click()
    await this.page.getByRole('dialog', { name: 'Compare models' }).getByRole('button', { name: 'Compare' }).click()
  }
  /** What a model made of it, beside the others. */
  side(name: string) {
    return this.page.getByRole('region', { name, exact: true })
  }
  /** Ends the turn of a chat that was told to `hold`. */
  goOn() {
    writeFileSync(join(this.home, 'go-on'), '')
  }
  /** Sets a follow-up for tomorrow in the open chat. */
  async followUp(text: string) {
    await this.page.keyboard.press('Meta+k')
    await this.page.keyboard.type('follow up')
    await this.page.keyboard.press('Enter')
    const form = this.page.getByRole('dialog', { name: 'Follow up' })
    await form.getByLabel('Message').fill(text)
    await form.getByRole('button', { name: 'Save' }).click()
    await expect(this.page.getByRole('region', { name: 'Follow-up' })).toContainText(text)
  }
  /** Does something while the backend can't answer yet. */
  async beforeAnswers(work: () => Promise<void>) {
    const pid = await this.app.evaluate(
      ({ app }) => app.getAppMetrics().find(({ name }) => name === 'Hearthside backend')?.pid,
    )
    if (pid === undefined) throw new Error('The backend was not found.')
    process.kill(pid, 'SIGSTOP')
    try {
      await work()
    } finally {
      process.kill(pid, 'SIGCONT')
    }
  }
  transcript() {
    return this.page.getByRole('log')
  }
  sidebar() {
    return this.page.getByRole('navigation')
  }
  /** Opens or closes one of the panels: Changes, Files, Pull request, Terminal. */
  async panel(name: string) {
    // The one of the pull request goes on with how that is.
    const button = this.page
      .getByRole('toolbar', { name: 'Panels' })
      .getByRole('button', { name: new RegExp(`^${name}`) })
    await button.click()
  }
}

/** How well text stands out from all that is behind it, as WCAG counts it. `highlight`: where the page marks it so. */
export const contrastOf = (text: Locator, highlight?: string) =>
  text.evaluate((element, highlight) => {
    const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
    if (!canvas) throw new Error('There is no canvas.')
    const luminance = () => {
      const [red = 0, green = 0, blue = 0] = [...canvas.getImageData(0, 0, 1, 1).data].map((value) => {
        const part = value / 255
        return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4
      })
      return 0.2126 * red + 0.7152 * green + 0.0722 * blue
    }
    const paint = (colour: string) => {
      canvas.fillStyle = colour
      canvas.fillRect(0, 0, 1, 1)
    }
    const looks = highlight ? [getComputedStyle(element, `::highlight(${highlight})`)] : []
    for (let at: Element | null = element; at; at = at.parentElement) looks.push(getComputedStyle(at))
    for (const { backgroundColor } of looks.toReversed()) paint(backgroundColor)
    const behind = luminance()
    paint(looks[0]?.color ?? '')
    const [dark = 0, light = 0] = [behind, luminance()].sort((a, b) => a - b)
    return (light + 0.05) / (dark + 0.05)
  }, highlight)

/** Starts it again with a git that does `instead` for arguments like `which`, as long as the file is there that this gives. */
const withOtherGit = async (hearthside: Hearthside, which: string, instead: (file: string) => string) => {
  const bin = join(hearthside.home, 'bin')
  const file = join(bin, 'other')
  const git = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
  mkdirSync(bin)
  writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase "$*" in ${which}) ${instead(file)};; esac\nexec '${git}' "$@"\n`, {
    mode: 0o755,
  })
  await hearthside.app.close()
  await hearthside.launch({ PATH: `${bin}:${process.env.PATH}` })
  return file
}
export const withBreakableGit = (hearthside: Hearthside, which: string) =>
  withOtherGit(hearthside, which, (file) => `echo "$*" >> '${file}.log'; [ -e '${file}' ] && echo broken >&2 && exit 1`)
/** It waits instead. */
export const withHeldGit = (hearthside: Hearthside, which: string) =>
  withOtherGit(hearthside, which, (file) => `echo "$*" >> '${file}.log'; while [ -e '${file}' ]; do sleep 0.1; done`)

/** Takes a folder of the test for the app's own source, which is a folder of whoever runs this. */
export const takeAsSource = async ({ page, project }: Hearthside, folder = project) => {
  const args = ['rev-parse', '--path-format=absolute', '--git-common-dir']
  const source = dirname(execFileSync('git', args, { cwd: import.meta.dirname, encoding: 'utf8' }).trim())
  await page.route(/\.js$/, (route) => {
    const file = join(import.meta.dirname, '../../out/renderer', new URL(route.request().url()).pathname)
    const body = readFileSync(file, 'utf8').replaceAll(JSON.stringify(source), JSON.stringify(folder))
    return route.fulfill({ contentType: 'text/javascript', body })
  })
  await page.reload()
}

/** As on a busy Mac. */
export const drawLate = (page: Page) =>
  page.evaluate(() => {
    const draw = window.requestAnimationFrame.bind(window)
    window.requestAnimationFrame = (run) => window.setTimeout(() => draw(run), 300)
  })

/** `hearthside` is a running app with the project and an empty thread in it. */
export const test = base.extend<{ hearthside: Hearthside }>({
  hearthside: async ({ browserName: _ }, use) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'hearthside-')))
    const it = new Hearthside(home, join(home, 'code', 'shop'))
    it.write('README.md', '# Shop\n')
    writeFileSync(join(home, '.gitconfig'), '[user]\n  name = Test\n  email = test@example.com\n')
    const commit = [
      ['init', '-qb', 'main'],
      ['add', '.'],
      ['-c', 'user.name=T', '-c', 'user.email=t@e', 'commit', '-qm', 'First'],
    ]
    for (const args of commit) it.git(...args)
    await it.launch()
    await it.addProject()
    await it.newThread()
    await use(it)
    await it.app.close()
    rmSync(home, { recursive: true, force: true })
  },
})
export { expect }
