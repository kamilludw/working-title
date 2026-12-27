import type { TransactionSpec } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { RegistryContext } from '@effect/atom-react'
import { Effect, Exit } from 'effect'
import { AtomRegistry } from 'effect/reactivity'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { assert, expect, it, vi } from 'vitest'
import { bufferOf, isUnsaved } from '../src/renderer/files/buffer.ts'
import {
  browsingAtom,
  bufferAtom,
  folderAtom,
  formatOnSaveAtom,
  inHalf,
  tabsAtom,
} from '../src/renderer/files/state.ts'
import { NO_TABS, show } from '../src/renderer/files/tabs.ts'
import { type Buffers, savers, useBuffers, views } from '../src/renderer/files/useBuffers.ts'
import { openDocument, openDocuments } from '../src/renderer/language/documents.ts'
import { noteAtom } from '../src/renderer/language/state.ts'
import { type Actions, useActions } from '../src/renderer/language/useActions.ts'
import { openedAtom } from '../src/renderer/ui.ts'
import { type Place, ProjectId } from '../src/shared/domain.ts'
import { type FileNow, FileVersion, NO_STYLE, type SaveResult } from '../src/shared/rpc/files.ts'
import type { DocumentState } from '../src/shared/rpc/language.ts'

const backend = vi.hoisted(() => ({ client: null as unknown }))
vi.mock('../src/renderer/call.ts', async (original) => ({
  ...(await original<object>()),
  useCall: () => (request: (client: never) => Effect.Effect<unknown>) =>
    Effect.runPromise(Effect.as(request(backend.client as never), true)),
}))

const PLACE: Place = { projectId: ProjectId.make('p'), threadId: null }

const version = (number: number) => FileVersion.make(String(number))

let opened = 0
/** Two open files, `lib/a.ts` and `lib/b.ts`, whose saves are answered by hand. */
const open = () => {
  // The write numbers of a file outlive its window.
  const folder = `/saving${++opened}`
  const sent: Array<{ readonly text: string; readonly answer: (result: SaveResult) => void }> = []
  backend.client = (_: string, { text }: { text: string }) =>
    Effect.promise(() => new Promise((answer) => sent.push({ text, answer })))
  const registry = AtomRegistry.make({ initialValues: [[folderAtom(PLACE), folder]] })
  registry.mount(folderAtom(PLACE))
  const atom = bufferAtom(`${folder}/lib/a.ts`)
  registry.mount(atom)
  for (const name of ['a.ts', 'b.ts'])
    registry.set(
      bufferAtom(`${folder}/lib/${name}`),
      bufferOf(name, { text: '', version: version(0), style: NO_STYLE }),
    )
  registry.set(tabsAtom(folder), show(show(NO_TABS, 'lib/a.ts'), 'lib/b.ts'))
  const got: Array<{ readonly buffers: Buffers; readonly actions: Actions }> = []
  const Hook = () => {
    const buffers = useBuffers(PLACE)
    got.push({ buffers, actions: useActions(PLACE, 'lib/a.ts', buffers, () => {}) })
    return null
  }
  renderToStaticMarkup(createElement(RegistryContext, { value: registry }, createElement(Hook)))
  const { actions, buffers } = got[0] ?? expect.unreachable()
  const buffer = () => registry.get(atom) ?? expect.unreachable()
  return {
    actions,
    buffers,
    file: `${folder}/lib/a.ts`,
    registry,
    sent,
    save: () => buffers.save('lib/a.ts'),
    read: (now: FileNow) => buffers.read('lib/a.ts', now),
    removed: buffers.removed,
    tabs: () => registry.get(tabsAtom(folder)).open,
    text: () => buffer().doc.toString(),
    type: (insert: string) =>
      registry.set(atom, buffer().update({ changes: { from: buffer().doc.length, insert } }).state),
    isSaved: () => !isUnsaved(buffer()),
  }
}
const savedAs = (writeNumber: number): SaveResult => ({
  _tag: 'Saved',
  version: version(writeNumber),
  writeNumber,
})

const onDisk = (text: string, number: number, writeNumber: number): FileNow => ({
  content: { _tag: 'Text', text, version: version(number), style: NO_STYLE },
  writeNumber,
})

it('⌘S during a save also saves what was typed since', async () => {
  const { isSaved, save, sent, type } = open()
  type('one')
  const first = save()
  type(' two')
  const others = [save(), save()]
  assert.deepStrictEqual(
    sent.map(({ text }) => text),
    ['one'],
  )
  sent[0]?.answer(savedAs(1))
  await vi.waitFor(() => assert.strictEqual(sent[1]?.text, 'one two'))
  sent[1]?.answer(savedAs(2))
  assert.deepStrictEqual(await Promise.all([first, ...others]), [true, true, true])
  assert.deepStrictEqual([sent.length, isSaved()], [2, true])
})

it('⌘S during a save that is refused does not write over what is there now', async () => {
  const { save, sent, type } = open()
  type('one')
  const [first, second] = [save(), save()]
  sent[0]?.answer({ _tag: 'Changed', now: onDisk('theirs', 9, 1) })
  assert.deepStrictEqual([await first, await second, sent.length], [false, false, 1])
})

it('what is read during a save waits for its answer, and counts only if it is newer', async () => {
  for (const [seen, after] of [
    [onDisk('one\ntheirs', 2, 1), 'one\ntheirs'],
    [onDisk('', 0, 0), 'one'],
  ] as const) {
    const { isSaved, read, save, sent, text, type } = open()
    type('one')
    const saving = save()
    read(seen)
    assert.strictEqual(text(), 'one')
    sent[0]?.answer(savedAs(1))
    assert.deepStrictEqual([await saving, text(), isSaved()], [true, after, true])
  }
})

it('a removed folder closes its files, but not one with unsaved text', () => {
  const { removed, tabs, text, type } = open()
  type('mine')
  removed('lib')
  assert.deepStrictEqual([tabs(), text()], [['lib/a.ts'], 'mine'])
})

/** `lib/a.ts` on screen, with Format on save on and a formatter that does `format`. */
const openFormatted = (format: () => Promise<Exit.Exit<unknown, unknown>>, servers: DocumentState['servers'] = []) => {
  const window = open()
  const { actions, file, registry } = window
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })
  vi.stubGlobal('window', { bridge: { confirmCloseFile: async () => 'save', flushStorage: () => {} } })
  registry.set(formatOnSaveAtom, true)
  const view = {
    get state() {
      return registry.get(bufferAtom(file))
    },
    dispatch: (spec: TransactionSpec) => registry.set(bufferAtom(file), view.state?.update(spec).state ?? null),
  }
  views.set(file, view as unknown as EditorView)
  const run = (request: (client: never) => unknown) =>
    request(((tag: string) => (tag === 'SyncDocument' ? Promise.resolve(Exit.succeed(1)) : format())) as never)
  const document = openDocument(registry, run as never, { place: PLACE, path: 'lib/a.ts', file }, () => {})
  document.receive({ servers, triggers: { completion: '', signature: '' }, problems: [] })
  openDocuments.set(file, document)
  savers.set(inHalf('left', file), actions.save)
  return window
}
const tidied = Exit.succeed([
  { range: { start: { line: 0, character: 4 }, end: { line: 0, character: 6 } }, text: ' ' },
])

it('formats before Save in the question on closing, and before a test run', async () => {
  const closing = openFormatted(async () => tidied)
  closing.type('one,  two')
  const closed = closing.buffers.close('lib/a.ts')
  await vi.waitFor(() => assert.strictEqual(closing.sent[0]?.text, 'one, two'))
  closing.sent[0]?.answer(savedAs(1))
  await closed
  assert.deepStrictEqual([closing.tabs(), closing.sent.length], [['lib/b.ts'], 1])

  const running = openFormatted(async () => tidied)
  running.type('one,  two')
  const saved = running.buffers.saveAsUser('lib/a.ts')
  await vi.waitFor(() => assert.strictEqual(running.sent[0]?.text, 'one, two'))
  running.sent[0]?.answer(savedAs(1))
  assert.isTrue(await saved)
})

it('closes with the text as it was typed when the formatter fails', async () => {
  const { buffers, sent, tabs, type } = openFormatted(async () => Exit.fail(new Error('Gone')))
  type('one,  two')
  const closed = buffers.close('lib/a.ts')
  await vi.waitFor(() => assert.strictEqual(sent[0]?.text, 'one,  two'))
  sent[0]?.answer(savedAs(1))
  await closed
  assert.deepStrictEqual([tabs(), sent.length], [['lib/b.ts'], 1])
})

it('closes without a formatter that never answers, and with what was typed meanwhile', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const { buffers, sent, tabs, type } = openFormatted(() => new Promise(() => {}))
    type('one,  two')
    const closed = buffers.close('lib/a.ts')
    await vi.advanceTimersByTimeAsync(1_000)
    type(' three')
    await vi.advanceTimersByTimeAsync(500)
    assert.strictEqual(sent[0]?.text, 'one,  two three')
    sent[0]?.answer(savedAs(1))
    await closed
    assert.deepStrictEqual([tabs(), sent.length], [['lib/b.ts'], 1])
  } finally {
    vi.useRealTimers()
  }
})

it('keeps a file open that is saved formatted but was refused', async () => {
  const { buffers, sent, tabs, text, type } = openFormatted(async () => tidied)
  type('one,  two')
  const closed = buffers.close('lib/a.ts')
  await vi.waitFor(() => assert.strictEqual(sent.length, 1))
  sent[0]?.answer({ _tag: 'Changed', now: onDisk('theirs', 9, 1) })
  await closed
  assert.deepStrictEqual([tabs().length, text()], [2, 'one, two'])
})

it('lists references that come late only for who still waits for them', async () => {
  const server = { name: 'TypeScript', state: { _tag: 'Ready' } } as const
  for (const goesOn of [false, true]) {
    const { promise, resolve } = Promise.withResolvers<Exit.Exit<unknown>>()
    const { actions, registry, type } = openFormatted(() => promise, [server])
    registry.mount(openedAtom)
    type('price')
    registry.set(browsingAtom, false)
    await actions.findReferences()
    assert.strictEqual(registry.get(noteAtom), 'Looking…')
    if (goesOn) registry.set(openedAtom, ProjectId.make('other'))
    resolve(Exit.succeed({ complete: true, matches: [{ path: 'lib/b.ts', line: 1, text: 'price', ranges: [] }] }))
    const note = goesOn ? 'References found. Ask again to see them.' : null
    await vi.waitFor(() =>
      assert.deepStrictEqual([registry.get(noteAtom), registry.get(browsingAtom)], [note, !goesOn]),
    )
  }
})
