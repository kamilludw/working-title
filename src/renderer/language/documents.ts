import { type ChangeDesc, ChangeSet, type EditorState, type Text } from '@codemirror/state'
import { Effect, Exit, Stream } from 'effect'
import { Atom, type AtomRegistry } from 'effect/reactivity'
import type { Place } from '../../shared/domain.ts'
import type { DocumentState, Position, Problem, Range } from '../../shared/rpc/language.ts'
import { again } from '../again.ts'
import { Backend } from '../backend.ts'
import { messageOf } from '../call.ts'
import { bufferAtom } from '../files/state.ts'
import type { Run } from '../terminal/view.ts'

/** How long the user has to pause before the servers hear of a new text, in milliseconds. */
const PAUSE = 150

export const offsetIn = (doc: Text, { character, line }: Position) => {
  if (line >= doc.lines) return doc.length
  const { from, to } = doc.line(line + 1)
  return Math.min(from + character, to)
}
export const positionIn = (doc: Text, offset: number): Position => {
  const { from, number } = doc.lineAt(offset)
  return { line: number - 1, character: offset - from }
}
export const rangeIn = (doc: Text, { from, to }: { readonly from: number; readonly to: number }): Range => ({
  start: positionIn(doc, from),
  end: positionIn(doc, to),
})

/** A text that the servers were given, and what has been typed since. */
interface Sent {
  readonly doc: Text
  /** Null until the backend has told. */
  version: number | null
  since: ChangeDesc
}
export interface Placed {
  readonly from: number
  readonly to: number
  readonly problem: Problem
}

/**
 * Problems of earlier texts at the places where their code is now. Null when some are about a text that isn't known yet.
 */
export const placeProblems = (
  sent: ReadonlyArray<Pick<Sent, 'doc' | 'version' | 'since'>>,
  problems: DocumentState['problems'],
): ReadonlyArray<Placed> | null => {
  const placed: Array<Placed> = []
  for (const { items, version } of problems) {
    // The last: a text can have come back, with the version it had.
    const base = sent.findLast((one) => one.version === version)
    if (!base) {
      if (sent.some((one) => one.version === null)) return null
      continue
    }
    for (const problem of items) {
      const [from, to] = [offsetIn(base.doc, problem.range.start), offsetIn(base.doc, problem.range.end)]
      const now = { from: base.since.mapPos(from, 1), to: base.since.mapPos(to, -1) }
      // The code it was about is gone.
      if (now.to < now.from || (now.to === now.from && to > from)) continue
      placed.push({ ...now, problem })
    }
  }
  return placed.sort((a, b) => a.from - b.from || a.to - b.to)
}

type Client = Backend['Service']
type At = { readonly place: Place; readonly path: string }
/** What the servers say about an open file. One without a server ends it, and isn't asked for again. */
export const documentNews = (of: At) =>
  Backend.runtime.atom(again(Stream.unwrap(Backend.use((client) => Effect.succeed(client('OpenDocument', of))))))
export type Answer<A> =
  | { readonly _tag: 'Answer'; readonly value: A /** The text it is about. */; readonly doc: Text }
  | { readonly _tag: 'Failed'; readonly why: string }

/** An open file, as its language servers know it. */
export interface LanguageDocument {
  /** Takes in what the servers say. */
  readonly receive: (state: DocumentState) => void
  readonly state: () => DocumentState | null
  /** Its servers are still being looked for. */
  readonly isPending: () => boolean
  /** The state, once it is known. */
  readonly settled: () => Promise<DocumentState | null>
  /** There is no server for such a file. */
  readonly end: () => void
  /** Asks about the text as it is now. By the time of the answer there can be another one. `runIt` is for one that can be ended. */
  readonly ask: <A>(request: (client: Client, at: At) => Effect.Effect<A, unknown>, runIt?: Run) => Promise<Answer<A>>
  /** What the user, or the disk, did to the text on screen. */
  readonly changed: (changes: ChangeDesc) => void
  /** The text is on screen again. Nobody told what happened to it meanwhile. */
  readonly shown: () => void
  readonly placed: () => ReadonlyArray<Placed> | null
  /** Tells the servers at once what they don't know yet. */
  readonly flush: () => Promise<unknown>
  readonly close: () => void
}

/** By the absolute path of the file. */
export const openDocuments = new Map<string, LanguageDocument>()
/** Until the servers have the last text of those that were closed. */
let leaving: Promise<unknown> = Promise.resolve()
export const documentStateAtom = Atom.family((_file: string) =>
  Atom.make<DocumentState | null>(null).pipe(Atom.keepAlive),
)

export const openDocument = (
  registry: AtomRegistry.AtomRegistry,
  run: Run,
  { file, ...at }: At & { readonly file: string },
  /** Problems may be different, or somewhere else. */
  onProblems: () => void,
): LanguageDocument => {
  let state: DocumentState | null = null
  let isPending = true
  let sent: Array<Sent> = []
  let sending: Promise<void> = Promise.resolve()
  let timer: ReturnType<typeof setTimeout> | undefined
  const { promise: told, resolve } = Promise.withResolvers<void>()
  const end = () => {
    isPending = false
    resolve()
  }
  const docNow = () => registry.get(bufferAtom(file))?.doc ?? null

  const receive = (next: DocumentState) => {
    state = next
    registry.set(documentStateAtom(file), next)
    const oldest = Math.min(...next.problems.map(({ version }) => version))
    sent = sent.filter((one, index) => index === sent.length - 1 || one.version === null || one.version >= oldest)
    onProblems()
  }
  /** One at a time, so that the servers get every text in order. */
  const send = () => {
    clearTimeout(timer)
    const doc = docNow()
    if (doc === null || sent.at(-1)?.doc === doc) return sending
    const one: Sent = { doc, version: null, since: ChangeSet.empty(doc.length) }
    sent.push(one)
    sending = sending
      .then(() => run((client) => client('SyncDocument', { ...at, text: doc.toString() })))
      .then((exit) => {
        if (Exit.isSuccess(exit)) one.version = exit.value as number
        // The next question sends it again.
        else sent = sent.filter((other) => other !== one)
        onProblems()
      })
    return sending
  }
  const flush = () => (state === null ? sending : send())
  const onBuffer = (buffer: EditorState | null) => {
    if (state === null || buffer === null || buffer.doc === sent.at(-1)?.doc) return
    clearTimeout(timer)
    timer = setTimeout(send, PAUSE)
  }
  const unsubscribe = registry.subscribe(bufferAtom(file), onBuffer)

  return {
    receive: (next) => {
      const isFirst = state === null
      receive(next)
      end()
      if (isFirst) void send()
    },
    state: () => state,
    isPending: () => isPending,
    settled: () => told.then(() => state),
    end,
    ask: async <A>(request: (client: Client, at: At) => Effect.Effect<A, unknown>, runIt = run): Promise<Answer<A>> => {
      const doc = docNow()
      if (doc === null) return { _tag: 'Failed', why: 'The file is closed.' }
      // An answer can be about the text of any file.
      await Promise.all([send(), leaving, ...[...openDocuments.values()].map((other) => other.flush())])
      const exit = await runIt((client) => request(client, at) as Effect.Effect<A, { readonly message: string }>)
      return Exit.isSuccess(exit)
        ? { _tag: 'Answer', value: exit.value as A, doc }
        : { _tag: 'Failed', why: messageOf(exit.cause) }
    },
    changed: (changes) => {
      for (const one of sent) one.since = one.since.composeDesc(changes)
    },
    shown: () => {
      const doc = docNow()
      sent = sent.filter((one) => one.doc === doc && one.since.empty)
      if (state === null) return
      void send()
      onProblems()
    },
    placed: () => (state === null ? null : placeProblems(sent, state.problems)),
    flush,
    close: () => {
      leaving = Promise.all([leaving, flush()])
      clearTimeout(timer)
      end()
      unsubscribe()
      registry.set(documentStateAtom(file), null)
    },
  }
}
