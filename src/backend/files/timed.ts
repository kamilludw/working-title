import { createContext, Script } from 'node:vm'
import { Effect } from 'effect'
import { Rejected } from '../../shared/rejected.ts'

/** How long expressions may take in all, in milliseconds: nothing else happens here meanwhile. */
const LONGEST = 1_000
const work = new Script('work()')

/** Runs one search with an expression after another. Only another context can stop one that takes for ever. */
export const makeTimed = () => {
  const context = createContext({})
  let left = LONGEST
  return <A>(search: () => A) =>
    Effect.try({
      try: (): A => {
        const started = performance.now()
        context.work = search
        const found = work.runInContext(context, { timeout: Math.max(1, Math.ceil(left)) })
        left -= performance.now() - started
        return found
      },
      catch: (error) =>
        new Rejected({
          message:
            (error as NodeJS.ErrnoException).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT'
              ? 'This expression takes too long.'
              : (error as Error).message,
        }),
    })
}
