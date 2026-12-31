import { Worker } from 'node:worker_threads'
import { Effect } from 'effect'
import type { ConversationId } from '../../shared/rpc/bringIn.ts'
import type { Places } from '../bringIn/places.ts'
import type { Said } from '../bringIn/said.ts'
import { type Adopted, type Cut, type Kept, ProviderError } from '../Driver.ts'
import type { Env } from '../LoginEnv.ts'

export type Question =
  | { readonly _tag: 'List' }
  | { readonly _tag: 'Adopt'; readonly places: Places; readonly id: ConversationId }
  | { readonly _tag: 'Copy'; readonly cut: Cut }
  | { readonly _tag: 'Forget'; readonly id: string }
  | { readonly _tag: 'Keep'; readonly ids: ReadonlyArray<string>; readonly quietSince: number }
  | { readonly _tag: 'Before'; readonly id: string; readonly step: string }
  /** Answers once for each, in this order. */
  | { readonly _tag: 'Hear'; readonly ids: ReadonlyArray<ConversationId> }

/** The build has it beside the backend, under the same name. */
const WORKER = new URL(import.meta.url.endsWith('.ts') ? 'historyWorker.ts' : 'historyWorker.js', import.meta.url)

/**
 * Reads what Claude kept. In a thread of its own: there can be hundreds of megabytes, and the SDK only learns from the
 * environment which account's folder to look in.
 */
const askHistory = <A>(question: Question, env: Env) =>
  Effect.callback<A, ProviderError>((resume) => {
    const worker = new Worker(WORKER, { workerData: question, env })
    const fail = (reason: string) =>
      resume(new ProviderError({ message: `Could not read Claude’s conversations. ${reason}` }))
    worker.once('message', (answer: A) => resume(Effect.succeed(answer)))
    worker.once('error', (error) => fail(error instanceof Error ? error.message : String(error)))
    worker.once('exit', () => fail('It stopped early.'))
    return Effect.promise(() => worker.terminate())
  }).pipe(
    Effect.timeoutOrElse({
      duration: '1 minute',
      orElse: () => new ProviderError({ message: 'Claude’s conversations took too long to read.' }),
    }),
  )

export const listConversations = (env: Env) => askHistory<ReadonlyArray<Kept>>({ _tag: 'List' }, env)

export const adopt = (id: ConversationId, places: Places, env: Env) =>
  Effect.flatMap(askHistory<Adopted | null>({ _tag: 'Adopt', places, id }, env), (adopted) =>
    adopted ? Effect.succeed(adopted) : new ProviderError({ message: 'Claude no longer has this conversation.' }),
  )

export const copyUpTo = (cut: Cut, env: Env) =>
  Effect.flatMap(askHistory<string | null>({ _tag: 'Copy', cut }, env), (copy) =>
    copy === null ? new ProviderError({ message: 'There is nothing before this message.' }) : Effect.succeed(copy),
  )

export const forget = (id: string, env: Env) => askHistory<void>({ _tag: 'Forget', id }, env)

export const keep = (ids: ReadonlyArray<string>, quietSince: number, env: Env) =>
  askHistory<void>({ _tag: 'Keep', ids, quietSince }, env)

export const NO_STEP = 'Claude no longer has this step in its conversation.'
export const entryBefore = (id: string, step: string, env: Env) =>
  Effect.flatMap(askHistory<string | null>({ _tag: 'Before', id, step }, env), (entry) =>
    entry === null ? new ProviderError({ message: NO_STEP }) : Effect.succeed(entry),
  )

const PATIENCE = 60_000

/** Tells what was said in each, one after another. Gives how many it got through before one was too much for it. */
export const hear = (
  ids: ReadonlyArray<ConversationId>,
  env: Env,
  tell: (id: ConversationId, said: ReadonlyArray<Said>) => void,
) =>
  Effect.callback<number>((resume) => {
    const worker = new Worker(WORKER, { workerData: { _tag: 'Hear', ids } satisfies Question, env })
    let count = 0
    const end = () => resume(Effect.succeed(count))
    let patience = setTimeout(end, PATIENCE)
    worker.on('message', (said: ReadonlyArray<Said>) => {
      clearTimeout(patience)
      const id = ids[count++]
      if (id !== undefined) tell(id, said)
      if (count === ids.length) end()
      else patience = setTimeout(end, PATIENCE)
    })
    // One that is too big for its memory ends it.
    worker.once('error', end)
    worker.once('exit', end)
    return Effect.promise(() => {
      clearTimeout(patience)
      return worker.terminate()
    })
  })
