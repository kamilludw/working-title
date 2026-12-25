import { RegistryContext } from '@effect/atom-react'
import { Effect } from 'effect'
import { AtomRegistry } from 'effect/reactivity'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { assert, expect, it, vi } from 'vitest'
import { bufferOf, isUnsaved } from '../src/renderer/files/buffer.ts'
import { bufferAtom, folderAtom } from '../src/renderer/files/state.ts'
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

/** An open file `a.ts` whose saves are answered by hand. */
const open = () => {
  const sent: Array<{ readonly text: string; readonly answer: (result: SaveResult) => void }> = []
  backend.client = (_: string, { text }: { text: string }) =>
    Effect.promise(() => new Promise((answer) => sent.push({ text, answer })))
  const registry = AtomRegistry.make({ initialValues: [[folderAtom(PLACE), '/saving']] })
  registry.mount(folderAtom(PLACE))
  const atom = bufferAtom('/saving/a.ts')
  registry.mount(atom)
  registry.set(atom, bufferOf('a.ts', { text: '', version: FileVersion.make('0'), style: NO_STYLE }))
  let buffers: Buffers | null = null
  const Hook = () => {
    buffers = useBuffers(PLACE)
    return null
  }
  renderToStaticMarkup(createElement(RegistryContext, { value: registry }, createElement(Hook)))
  const buffer = () => registry.get(atom) ?? expect.unreachable()
  return {
    sent,
    save: () => (buffers ?? expect.unreachable()).save('a.ts'),
    type: (insert: string) =>
      registry.set(atom, buffer().update({ changes: { from: buffer().doc.length, insert } }).state),
    isSaved: () => !isUnsaved(buffer()),
  }
}
const savedAs = (writeNumber: number): SaveResult => ({
  _tag: 'Saved',
  version: FileVersion.make(String(writeNumber)),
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
  const content = { _tag: 'Text', text: 'theirs', version: FileVersion.make('9'), style: NO_STYLE } as const
  const now: FileNow = { content, writeNumber: 1 }
  sent[0]?.answer({ _tag: 'Changed', now })
  assert.deepStrictEqual([await first, await second, sent.length], [false, false, 1])
})
