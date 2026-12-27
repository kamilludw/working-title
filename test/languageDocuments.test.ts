import { LanguageDescription } from '@codemirror/language'
import { setDiagnostics } from '@codemirror/lint'
import { ChangeSet, EditorState, Text } from '@codemirror/state'
import { describe, expect, it } from '@effect/vitest'
import { Effect, Exit, Layer, Stream } from 'effect'
import { AtomRegistry } from 'effect/reactivity'
import { vi } from 'vitest'
import { askNow } from '../src/renderer/again.ts'
import { Backend } from '../src/renderer/backend.ts'
import { bufferOf } from '../src/renderer/files/buffer.ts'
import { bufferAtom } from '../src/renderer/files/state.ts'
import { documentNews, openDocument, openDocuments, placeProblems } from '../src/renderer/language/documents.ts'
import { nameAt } from '../src/renderer/language/name.ts'
import { finer, problemsAsText, selectionAsText } from '../src/renderer/language/useActions.ts'
import { languages } from '../src/renderer/languages.ts'
import { ProjectId } from '../src/shared/domain.ts'
import { FileVersion } from '../src/shared/rpc/files.ts'
import type { DocumentState, Problem } from '../src/shared/rpc/language.ts'

const at = (line: number, from: number, to: number): Problem => ({
  range: { start: { line, character: from }, end: { line, character: to } },
  severity: 'error',
  message: 'Bad',
  source: '',
  unused: false,
})
const doc = Text.of(['one', 'two three'])
const untouched = ChangeSet.empty(doc.length)

describe('problems of an earlier text', () => {
  const spots = (since: ChangeSet, problem = at(1, 4, 9)) =>
    placeProblems([{ doc, version: 2, since }], [{ version: 2, items: [problem] }])?.map(({ from, to }) => [from, to])

  it('are where their code is now', () => {
    expect(spots(untouched)).toEqual([[8, 13]])
    expect(spots(ChangeSet.of({ from: 0, insert: 'new\n' }, doc.length))).toEqual([[12, 17]])
    // Typed right before and after it.
    const around = [
      { from: 8, insert: 'a' },
      { from: 13, insert: 'b' },
    ]
    expect(spots(ChangeSet.of(around, doc.length))).toEqual([[9, 14]])
  })
  it('are gone with their code', () => {
    expect(spots(ChangeSet.of({ from: 6, to: 13 }, doc.length))).toEqual([])
  })
  it('come back with their code', () => {
    const gone = ChangeSet.of({ from: 6, to: 13 }, doc.length)
    // Undone before the servers heard of it, so it has the same version.
    const sent = [
      { doc, version: 2, since: gone.compose(gone.invert(doc)) },
      { doc, version: 2, since: untouched },
    ]
    expect(placeProblems(sent, [{ version: 2, items: [at(1, 4, 9)] }])).toMatchObject([{ from: 8, to: 13 }])
  })
  it('stay inside the text', () => {
    expect(spots(untouched, at(7, 0, 5))).toEqual([[13, 13]])
    expect(spots(untouched, at(0, 1, 99))).toEqual([[1, 3]])
  })
  it('wait until it is known which text they are about', () => {
    const sent = [
      { doc, version: 1, since: untouched },
      { doc, version: null, since: untouched },
    ]
    expect(placeProblems(sent, [{ version: 2, items: [at(0, 0, 1)] }])).toBeNull()
    expect(placeProblems(sent, [{ version: 1, items: [at(0, 0, 1)] }])).toHaveLength(1)
    // Of a text from before this window knew the file.
    expect(placeProblems(sent.slice(0, 1), [{ version: 0, items: [at(0, 0, 1)] }])).toEqual([])
  })
})

it('answers about the text that was asked about, not what was typed while it waited', async () => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })
  const registry = AtomRegistry.make()
  const buffer = bufferOf('a.ts', { text: 'one', version: FileVersion.make('1') })
  registry.set(bufferAtom('/w/a.ts'), buffer)
  const synced = Promise.withResolvers<void>()
  let calls = 0
  const run = async () => {
    if (calls++ === 0) await synced.promise
    return Exit.succeed(1)
  }
  const place = { projectId: ProjectId.make('p'), threadId: null }
  const document = openDocument(registry, run as never, { place, path: 'a.ts', file: '/w/a.ts' }, () => {})
  const asked = document.ask(() => Effect.succeed(1))
  registry.set(bufferAtom('/w/a.ts'), buffer.update({ changes: { from: 3, insert: ' two' } }).state)
  synced.resolve()
  const answer = await asked
  expect(answer._tag === 'Answer' && answer.doc.toString()).toBe('one')
  document.close()
  vi.unstubAllGlobals()
})

it('tells the servers what was typed in other files before it asks about one, also when they are gone from the screen', async () => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })
  const registry = AtomRegistry.make()
  const place = { projectId: ProjectId.make('p'), threadId: null }
  const told: Array<string> = []
  const known = { servers: ['ls'], triggers: { completion: '', signature: '' }, problems: [] }
  const open = async (path: string) => {
    const file = `/w/${path}`
    registry.set(bufferAtom(file), bufferOf(path, { text: path, version: FileVersion.make('1') }))
    const client = (request: string, { text }: { readonly text?: string }) =>
      Effect.sync(() => told.push(request === 'SyncDocument' ? `${text}` : 'asked'))
    const run = async (request: (of: typeof client) => Effect.Effect<unknown>) => {
      // As long as the way to the backend.
      await new Promise((resolve) => setTimeout(resolve, 5))
      return Effect.runPromiseExit(request(client))
    }
    const document = openDocument(registry, run as never, { place, path, file }, () => {})
    openDocuments.set(file, document)
    document.receive(known as never)
    const type = (insert: string) =>
      registry.update(bufferAtom(file), (buffer) => buffer?.update({ changes: { from: 0, insert } }).state ?? null)
    return { document, type, ask: () => document.ask((of) => of('FindDefinition' as never, {} as never) as never) }
  }
  const [a, b, c] = [await open('a.ts'), await open('b.ts'), await open('c.ts')]
  await a.ask()
  told.length = 0
  b.type('new ')
  c.type('last ')
  c.document.close()
  openDocuments.delete('/w/c.ts')
  await a.ask()
  expect(told.pop()).toBe('asked')
  expect(told.sort()).toEqual(['last c.ts', 'new b.ts'])
  for (const { document } of [a, b]) document.close()
  openDocuments.clear()
  vi.unstubAllGlobals()
})

describe('an open file whose folder was missing', () => {
  const place = { projectId: ProjectId.make('p'), threadId: null }
  const known: DocumentState = { servers: [], triggers: { completion: '', signature: '' }, problems: [] }

  it('is asked for again, but not when no server is for it', async () => {
    vi.useFakeTimers()
    let isThere = false
    const asked: Array<string> = []
    const client = (_: string, { path }: { readonly path: string }) =>
      Stream.suspend(() => {
        asked.push(path)
        if (path === 'a.txt') return Stream.empty
        return isThere
          ? Stream.concat(Stream.succeed(known), Stream.never)
          : Stream.fail(new Error('The folder is gone.'))
      })
    const registry = AtomRegistry.make({
      initialValues: [[Backend.runtime.layer, Layer.succeed(Backend, client as never)]],
    })
    const [code, text] = [documentNews({ place, path: 'a.ts' }), documentNews({ place, path: 'a.txt' })]
    for (const news of [code, text]) registry.mount(news)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(registry.get(code)._tag).toBe('Failure')
    isThere = true
    askNow()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(registry.get(code)).toMatchObject({ _tag: 'Success', value: known })
    expect(asked.sort()).toEqual(['a.ts', 'a.ts', 'a.txt'])
    registry.dispose()
    vi.useRealTimers()
  })
  it('gets its unsaved text to the servers once they answer', async () => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })
    const registry = AtomRegistry.make()
    registry.set(bufferAtom('/w/a.ts'), bufferOf('a.ts', { text: 'mine', version: FileVersion.make('1') }))
    const told: Array<unknown> = []
    const run = (request: (client: unknown) => Effect.Effect<unknown>) =>
      Effect.runPromiseExit(request((_: string, { text }: { text: string }) => Effect.sync(() => told.push(text))))
    const document = openDocument(registry, run as never, { place, path: 'a.ts', file: '/w/a.ts' }, () => {})
    // Each time that it fails.
    document.end()
    document.end()
    document.receive(known)
    await document.flush()
    expect(told).toEqual(['mine'])
    document.close()
    vi.unstubAllGlobals()
  })
})

describe('the name at the cursor', () => {
  /** With the cursor at `|`. */
  const nameIn = async (path: string, code: string) => {
    const extensions = (await LanguageDescription.matchFilename(languages, path)?.load()) ?? []
    const state = EditorState.create({ doc: code.replace('|', ''), extensions })
    const name = nameAt(state, code.indexOf('|'))
    return name && state.sliceDoc(name.from, name.to)
  }
  it('has the # of a private member', async () => {
    expect(await nameIn('a.ts', 'class A { #cou|nt = 1 }')).toBe('#count')
    expect(await nameIn('a.js', 'class A { #b() { this.|#count } }')).toBe('#count')
    expect(await nameIn('a.ts', 'class A { #b() { this.#count| } }')).toBe('#count')
  })
  it('is all between the quotes', async () => {
    expect(await nameIn('a.ts', "a['content|-type']")).toBe('content-type')
    expect(await nameIn('a.tsx', "type A = 'item-a|dded'")).toBe('item-added')
    expect(await nameIn('a.ts', "a[|'b']")).toBeNull()
    expect(await nameIn('a.ts', "a['|']")).toBeNull()
  })
  it('has the hyphens of an attribute or element', async () => {
    expect(await nameIn('a.tsx', 'const a = <div aria-la|bel="b" />')).toBe('aria-label')
    expect(await nameIn('a.jsx', 'const a = <my-element></|my-element>')).toBe('my-element')
    expect(await nameIn('a.tsx', 'const a = <A kind="big-o|ne" />')).toBe('big-one')
    expect(await nameIn('a.tsx', 'const a = <A>one-tw|o</A>')).toBe('two')
    expect(await nameIn('a.ts', 'const a = b-|c')).toBe('c')
  })
  it('is otherwise the word', async () => {
    expect(await nameIn('a.ts', 'const $sc|ope = 1')).toBe('$scope')
    expect(await nameIn('a.ts', '@Comp|onent class A {}')).toBe('Component')
    expect(await nameIn('a.py', "a['content|-type']")).toBe('content')
    expect(await nameIn('a.txt', 'one tw|o')).toBe('two')
    expect(await nameIn('a.ts', 'a = | 1')).toBeNull()
  })
})

it('leaves the cursor where it is when a formatter changes a long file in a few places', () => {
  const lines = Array.from({ length: 600 }, (_, at) => `const value${at} = compute(${at % 90}, 'some text')`)
  const text = lines.join('\n')
  const formatted = lines.map((line, at) => ([5, 200, 400, 590].includes(at) ? `${line};` : line)).join('\n')
  const before = EditorState.create({ doc: text })
  const anchor = before.doc.line(300).from + 4
  const { state } = before
    .update({ selection: { anchor } })
    .state.update({ changes: finer(text, { from: 0, to: text.length, insert: formatted }) })
  expect(state.doc.toString()).toBe(formatted)
  expect(state.doc.lineAt(state.selection.main.head).number).toBe(300)
})

it('leaves the cursor at its text when a formatter changes the indent', () => {
  const text = Array.from({ length: 20 }, (_, at) => [
    `const find${at} = (all) => {`,
    `    for (const one of all) {`,
    `        if (one.is${at}) {`,
    `            return null`,
    `        }`,
    `        if (at % 2 === 0) {`,
    `            keep${at}(one)`,
    `        }`,
    `    }`,
    `    return null`,
    `}`,
  ])
    .flat()
    .join('\n')
  const formatted = text.replace(/^ +/gm, (indent) => ' '.repeat(indent.length / 2))
  const state = EditorState.create({ doc: text })
  const changes = state.changes(finer(text, { from: 0, to: text.length, insert: formatted }))
  const after = changes.apply(state.doc)
  expect(after.toString()).toBe(formatted)
  const lines = Array.from({ length: state.doc.lines }, (_, at) => at + 1)
  expect(lines.filter((line) => after.lineAt(changes.mapPos(state.doc.line(line).to - 1)).number !== line)).toEqual([])
})

it('writes the problems of a file for an agent, without the hints', () => {
  const state = EditorState.create({ doc })
  const found = [
    { from: 8, to: 13, severity: 'warning', message: 'Two\nlines', source: 'biome x' },
    { from: 0, to: 3, severity: 'error', message: 'Bad' },
    { from: 0, to: 3, severity: 'hint', message: 'Unused' },
  ] as const
  expect(problemsAsText('src/a.ts', state.update(setDiagnostics(state, found)).state)).toBe(
    'Problems:\n- src/a.ts:1 error: Bad\n- src/a.ts:2 warning: Two\n  lines (biome x)',
  )
})

it('gives an agent the selected lines and where they are', () => {
  const doc = `one\n${'two\n'.repeat(99)}`
  const text = (anchor: number, head = anchor, isUnsaved = false) =>
    selectionAsText('a.ts', EditorState.create({ doc, selection: { anchor, head } }), isUnsaved)
  expect(text(5)).toBe('`a.ts:2`')
  expect(text(1, 2)).toBe('`a.ts:1`\n```\none\n```\n')
  // Not the line that it only touches.
  expect(text(0, 8)).toBe('`a.ts:1-2`\n```\none\ntwo\n```\n')
  expect(text(0, 300)).toBe('`a.ts:1-75`')
  expect(text(0, 300, true)).toContain('one\ntwo\n')
})
