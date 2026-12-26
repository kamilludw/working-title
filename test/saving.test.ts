import { RegistryContext } from '@effect/atom-react'
import { Effect } from 'effect'
import { AtomRegistry } from 'effect/reactivity'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { assert, expect, it, vi } from 'vitest'
import { bufferOf, isUnsaved } from '../src/renderer/files/buffer.ts'
import { bufferAtom, folderAtom, tabsAtom } from '../src/renderer/files/state.ts'
import { NO_TABS, show } from '../src/renderer/files/tabs.ts'
import { type Buffers, useBuffers } from '../src/renderer/files/useBuffers.ts'
import { type Place, ProjectId } from '../src/shared/domain.ts'
import { type FileNow, FileVersion, NO_STYLE, type SaveResult } from '../src/shared/rpc/files.ts'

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
  const got: Array<Buffers> = []
  const Hook = () => {
    got.push(useBuffers(PLACE))
    return null
  }
  renderToStaticMarkup(createElement(RegistryContext, { value: registry }, createElement(Hook)))
  const buffers = got[0] ?? expect.unreachable()
  const buffer = () => registry.get(atom) ?? expect.unreachable()
  return {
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
