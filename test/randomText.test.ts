import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { undo } from '@codemirror/commands'
import type { EditorState, Transaction, TransactionSpec } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { RegistryContext } from '@effect/atom-react'
import { Effect, Exit } from 'effect'
import { AtomRegistry } from 'effect/reactivity'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { readNow, saveText } from '../src/backend/files/files.ts'
import { baseOf, isUnsaved } from '../src/renderer/files/buffer.ts'
import { bufferAtom, folderAtom, formatOnSaveAtom, inHalf, tabsAtom } from '../src/renderer/files/state.ts'
import { NO_TABS, show } from '../src/renderer/files/tabs.ts'
import { type Buffers, savers, useBuffers, views } from '../src/renderer/files/useBuffers.ts'
import { openDocument, openDocuments } from '../src/renderer/language/documents.ts'
import { type Actions, useActions } from '../src/renderer/language/useActions.ts'
import { type Place, ProjectId } from '../src/shared/domain.ts'
import type { FileStyle, FileVersion } from '../src/shared/rpc/files.ts'

/**
 * What must hold for the text of an open file whatever happens to it in whatever order. The user types, saves and
 * switches, an agent writes the same files, and the backend answers late. All is real but the page, the formatter and
 * the order of the answers.
 */

interface Payload {
  readonly path: string
  readonly text: string
  readonly version: FileVersion | null
  readonly style: FileStyle
}
const backend = vi.hoisted(() => ({ client: null as unknown }))
const send = (request: (client: never) => Effect.Effect<unknown, unknown>) =>
  Effect.runPromiseExit(request(backend.client as never))
vi.mock('../src/renderer/call.ts', async (original) => ({
  ...(await original<object>()),
  useCall: () => async (request: Parameters<typeof send>[0]) => Exit.isSuccess(await send(request)),
}))

/** Those of a user and an agent who both only add lines, so that ⌘Z has to lead back to exactly what the agent wrote. */
const CALM = [
  'type type type type start start undo save save save format format show show add add add add settle',
  'work work work work work tell tell tell tell tell',
].flatMap((names) => names.split(' '))
const WILD = [...CALM, ...'cut cut close keep keep reload addLf remove latin putBack putBack'.split(' ')]
/** A formatter wraps and joins the lines that a user has just saved. */
const LAYOUT = 'type type save save settle settle settle settle split join add undo show'.split(' ')
const BOM = '\uFEFF'
const FILES = ['a.bat', 'b.ts'] as const
const PLACE: Place = { projectId: ProjectId.make('p'), threadId: null }
/** By which a text is known again: `<o1>` is the user's, `<a2>` the agent's. */
const marksIn = (text: string) => text.match(/<[ao]\d+>/g) ?? []
const without = (marks: ReadonlyArray<string>, text: string) => marks.filter((mark) => !text.includes(mark))
const quiet = async () => {
  for (let i = 0; i < 4; i++) await new Promise<void>((done) => setImmediate(done))
}

const play = async (seed: number, names: ReadonlyArray<string>, length: number) => {
  let state = seed
  const below = (count: number) => {
    state = (state * 48_271) % 2_147_483_647
    return state % count
  }
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'text-')))
  const fileOf = (path: string) => join(root, path)
  const done: Array<string> = []
  const wrong: Array<string> = []
  const check = (holds: boolean, what: string) => {
    if (!holds) wrong.push(`Seed ${seed}: ${what}, after ${done.join(' ')}`)
  }

  let count = 0
  const line = () => `let id = <a${++count}>;  x`
  const onDisk = (path: string) => (existsSync(fileOf(path)) ? readFileSync(fileOf(path), 'utf8') : '')
  const plain = (path: string) => onDisk(path).replace(BOM, '').replaceAll('\r\n', '\n')
  /** What the user has taken out or given up, and what was saved: an agent may take that out. */
  const [seenGo, landed] = [new Set<string>(), new Set<string>()]

  // The backend. What it is asked waits for its turn, and so does each answer.
  const work: Array<() => Promise<() => void>> = []
  const answers: Array<() => void> = []
  const texts = new Map<string, string>()
  const perform = async (tag: string, { path, style, text, version }: Payload) => {
    if (tag === 'SyncDocument') return texts.set(path, text).size
    if (tag === 'FormatDocument') {
      const old = texts.get(path) ?? ''
      const range = { start: { line: 0, character: 0 }, end: { line: old.split('\n').length, character: 0 } }
      return [{ range, text: old.replace(/ {2,}/g, ' ') }]
    }
    const before = onDisk(path)
    const result = await saveText(root, path, text, version, style)
    if (result._tag !== 'Saved') return result
    look()
    for (const mark of marksIn(text)) landed.add(mark)
    const gone = without(marksIn(before), text).filter((mark) => mark.startsWith('<a') && !seenGo.has(mark))
    check(gone.length === 0, `a save removed ${gone} of the agent’s`)
    const [after, isBat] = [onDisk(path), path === 'a.bat']
    check(text.includes('\r') || !(isBat ? /(^|[^\r])\n/ : /\r/).test(after), `${path} has other line endings`)
    check(after.startsWith(BOM) === isBat, `${path} has another byte order mark`)
    check((statSync(fileOf(path)).mode & 0o777) === (isBat ? 0o755 : 0o644), `${path} has another mode`)
    return result
  }
  backend.client = (tag: string, payload: Payload) =>
    Effect.promise(
      () => new Promise((resolve) => work.push(() => perform(tag, payload).then((answer) => () => resolve(answer)))),
    )

  // The window.
  const registry = AtomRegistry.make({ initialValues: [[folderAtom(PLACE), root]] })
  registry.mount(folderAtom(PLACE))
  const bufferOf = (path: string) => registry.get(bufferAtom(fileOf(path)))
  const textOf = (path: string) => bufferOf(path)?.doc.toString() ?? ''
  const lineAt = (path: string) => {
    const now = views.get(fileOf(path))?.state
    return now?.doc.lineAt(now.selection.main.head).text ?? ''
  }
  const using = (path: string) => {
    const got: Array<{ readonly buffers: Buffers; readonly actions: Actions }> = []
    const Hooks = () => {
      const buffers = useBuffers(PLACE)
      got.push({ buffers, actions: useActions(PLACE, path, buffers, () => {}) })
      return null
    }
    renderToStaticMarkup(createElement(RegistryContext, { value: registry }, createElement(Hooks)))
    return got[0] ?? expect.unreachable()
  }
  /** The mark that the cursor is right behind. */
  const markAt = (path: string) => {
    const now = views.get(fileOf(path))?.state
    return now?.doc.sliceString(0, now.selection.main.head).match(/<[ao]\d+>$/)?.[0] ?? ''
  }
  let watched = { path: '', last: '', isWaiting: false }
  /** How often an agent wrote since. Of several changes in one line only the line is known. */
  let writes = 0
  /** As the watcher does: it only tells what is different from before. */
  const look = () => {
    const mine = watched
    if (mine.isWaiting) return
    mine.isWaiting = true
    work.push(async () => {
      mine.isWaiting = false
      const now = await readNow(root, mine.path)
      return () => {
        if (watched !== mine || mine.last === JSON.stringify(now)) return
        mine.last = JSON.stringify(now)
        const [old, mark, isOne] = [lineAt(mine.path), markAt(mine.path), writes === 1]
        writes = 0
        using(mine.path).buffers.read(mine.path, now)
        const isThere = old !== '' && textOf(mine.path).split('\n').includes(old)
        check(!isThere || lineAt(mine.path) === old, `the cursor went from “${old}” to “${lineAt(mine.path)}”`)
        const text = textOf(mine.path)
        // With mixed line endings each line is another one.
        const isKnown = isOne && mark !== '' && text.includes(mark) && !text.includes('\r')
        check(!isKnown || markAt(mine.path) === mark, `the cursor left ${mark}`)
      }
    })
  }
  /** An editor without a page. Once closed, it stays as it was. */
  const editorFor = (path: string, buffer: EditorState) => ({
    state: buffer,
    dispatch(change: Transaction | TransactionSpec) {
      const { changes, state } = 'startState' in change ? change : this.state.update(change)
      this.state = state
      registry.set(bufferAtom(fileOf(path)), state)
      openDocuments.get(fileOf(path))?.changed(changes.desc)
    },
  })
  const draw = () => {
    const { shown } = registry.get(tabsAtom(root))
    if (shown === null) registry.set(tabsAtom(root), show(NO_TABS, FILES[0]))
    const path = shown ?? FILES[0]
    if (watched.path !== path) {
      watched = { path, last: '', isWaiting: false }
      look()
    }
    for (const one of FILES) {
      const [file, buffer] = [fileOf(one), bufferOf(one)]
      if (one !== path || !buffer) {
        views.delete(file)
        savers.delete(inHalf('left', file))
      } else if (!views.has(file)) {
        savers.set(inHalf('left', file), using(one).actions.save)
        views.set(file, editorFor(one, buffer) as unknown as EditorView)
        openDocuments.get(file)?.shown()
      }
      if (openDocuments.has(file)) continue
      const document = openDocument(registry, send as never, { place: PLACE, path: one, file }, () => {})
      document.receive({ servers: [], triggers: { completion: '', signature: '' }, problems: [] })
      openDocuments.set(file, document)
    }
    return path
  }
  const settle = async () => {
    while (work.length + answers.length > 0) {
      const answer = answers.shift() ?? (await work.shift()?.())
      answer?.()
      await quiet()
      draw()
    }
    const buffer = bufferOf(draw())
    const isSaved = buffer && !isUnsaved(buffer) && !baseOf(buffer).theirs
    const shown = textOf(watched.path).replaceAll('\r\n', '\n')
    check(!isSaved || shown === plain(watched.path), `${watched.path} looks saved, but isn’t`)
  }

  const agent = (path: string, text: string | Buffer) => {
    writeFileSync(fileOf(path), text)
    chmodSync(fileOf(path), path === 'a.bat' ? 0o755 : 0o644)
    writes++
    look()
  }
  const written = (path: string, all: ReadonlyArray<string>) =>
    agent(path, path === 'a.bat' ? BOM + all.join('\r\n') : all.join('\n'))
  const first = [line(), line(), line(), '']
  const goes = (text: string, own = '') => {
    for (const mark of marksIn(text)) if (mark.startsWith(`<${own}`)) seenGo.add(mark)
  }
  const step = async (name: string) => {
    const path = draw()
    const view = views.get(fileOf(path))
    const { actions, buffers } = using(path)
    const text = textOf(path)
    const buffer = bufferOf(path)
    const theirs = buffer && baseOf(buffer).theirs
    const at = view?.state.doc.line(1 + below(view.state.doc.lines))
    if (name === 'type' && view && at) {
      const insert = below(2) === 0 ? `<o${++count}>` : `\nlet id = <o${++count}>;  x`
      view.dispatch({
        changes: { from: at.to, insert },
        selection: { anchor: at.to + insert.length },
        userEvent: 'input.type',
      })
    } else if (name === 'start' && at) view?.dispatch({ selection: { anchor: at.from } })
    else if (name === 'cut') {
      goes(text)
      view?.dispatch({ changes: { from: 0, to: view.state.doc.length }, userEvent: 'delete.cut' })
    } else if (name === 'undo' && view) {
      undo({ state: view.state, dispatch: (transaction) => view.dispatch(transaction) })
      goes(without(marksIn(text), textOf(path)).join(''), 'o')
    } else if (name === 'save' || name === 'format') {
      registry.set(formatOnSaveAtom, name === 'format')
      void actions.save()
    } else if (name === 'show') registry.update(tabsAtom(root), (tabs) => show(tabs, FILES[below(2)] ?? path))
    // Without a line break nobody can tell how the file was written, once it is opened anew.
    else if (name === 'close' && text.includes('\n')) void buffers.close(path)
    else if (name === 'keep' && theirs && (theirs.text !== null || theirs.why === null)) {
      goes(theirs.text ?? '')
      buffers.keepMine(path)
    } else if (name === 'reload' && theirs) {
      goes(text + theirs.text)
      buffers.takeTheirs(path)
    } else if (name === 'add') {
      const all = plain(path).split('\n')
      written(path, all.toSpliced(below(all.length), 0, line()))
    } else if (name === 'addLf' && onDisk('a.bat').includes('\r')) agent('a.bat', `${onDisk('a.bat')}${line()}\n`)
    else if (name === 'split' || name === 'join') {
      // In the user's line, if it is there.
      const all = plain(path).split('\n')
      const own = all.indexOf(lineAt(path))
      const nth = own < 0 ? below(all.length) : own
      if (name === 'join') written(path, all.toSpliced(nth, 2, all.slice(nth, nth + 2).join('')))
      else written(path, all.with(nth, (all[nth] ?? '').replace(/; +/, ';\n  ')))
    } else if (name === 'latin') agent(path, Buffer.from('caf\u00e9', 'latin1'))
    else if (name === 'putBack') written(path, first)
    else if (name === 'remove') {
      rmSync(fileOf(path), { force: true })
      look()
    } else if (name === 'work' && work.length > 0) {
      const answer = await work.splice(below(work.length), 1)[0]?.()
      if (answer) answers.push(answer)
    } else if (name === 'tell') answers.shift()?.()
    else if (name === 'settle') await settle()
  }

  try {
    for (const path of FILES) written(path, first)
    await settle()
    for (let i = 0; i < length && wrong.length === 0; i++) {
      const name = names[below(names.length)] ?? 'settle'
      const were = FILES.map((path) => [path, marksIn(textOf(path))] as const)
      done.push(name)
      await step(name)
      await quiet()
      draw()
      for (const [path, marks] of were) {
        const lost = without(marks, textOf(path)).filter((mark) => mark.startsWith('<o'))
        const missing = lost.filter((mark) => !seenGo.has(mark) && !landed.has(mark))
        check(missing.length === 0, `${missing} of the user’s went from ${path}`)
      }
    }
    await settle()
    const view = views.get(fileOf(draw()))
    if (names === CALM && view && wrong.length === 0) {
      while (undo({ state: view.state, dispatch: (transaction) => view.dispatch(transaction) }));
      const [left, disk] = [view.state.doc.toString(), plain(watched.path)]
      check(!left.includes('<o'), `⌘Z leaves something of the user’s: ${left}`)
      check(!/^(?!let id = <a\d+>; {1,2}x$|$)/m.test(left), `⌘Z tears a line: ${left}`)
      const gone = without(marksIn(disk), left).filter((mark) => mark.startsWith('<a'))
      // An undone merge asks.
      check(gone.length === 0 || baseOf(view.state).theirs !== null, `⌘Z takes ${gone} of the agent’s: ${left}`)
    }
    return wrong[0] ?? null
  } finally {
    for (const path of FILES) {
      openDocuments.get(fileOf(path))?.close()
      openDocuments.delete(fileOf(path))
      views.delete(fileOf(path))
      savers.delete(inHalf('left', fileOf(path)))
    }
    rmSync(root, { recursive: true, force: true })
  }
}

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const store = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key),
  })
  vi.stubGlobal('window', { bridge: { confirmCloseFile: async () => 'save', flushStorage: () => {} } })
})
afterAll(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

/** The last four once found what the others don't. `SEEDS=2000 FROM=1` tries that many others. */
const { FROM = 1, SEEDS } = process.env
const seeds = SEEDS
  ? Array.from({ length: Number(SEEDS) }, (_, at) => Number(FROM) + at)
  : [...Array.from({ length: 30 }, (_, at) => at + 1), 111, 156, 21_109, 24_695]
it.each([
  ['add', CALM],
  ['do anything', WILD],
  ['change the same line', LAYOUT],
])('nothing is lost while a user and an agent %s', { timeout: 3_600_000 }, async (_, names) => {
  const found: Array<string> = []
  for (const seed of seeds) {
    const wrong = await play(seed, names, 40)
    if (wrong) found.push(wrong)
  }
  expect(found.slice(0, 5)).toEqual([])
})
