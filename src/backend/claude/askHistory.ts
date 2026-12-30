import { Worker } from 'node:worker_threads'
import { Effect } from 'effect'
import type { ConversationId } from '../../shared/rpc/bringIn.ts'
import type { Places } from '../bringIn/places.ts'
import { type Adopted, type Cut, type Kept, ProviderError } from '../Driver.ts'
import type { Env } from '../LoginEnv.ts'

export type Question =
  | { readonly _tag: 'List' }
  | { readonly _tag: 'Adopt'; readonly places: Places; readonly id: ConversationId }
  | { readonly _tag: 'Copy'; readonly cut: Cut }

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
