import { join } from 'node:path'
import { Effect, Layer } from 'effect'
import { Accounts } from '../src/backend/Accounts.ts'
import * as fakeDriver from '../src/backend/fakeDriver.ts'
import { Images } from '../src/backend/Images.ts'
import { Memory } from '../src/backend/Memory.ts'

/** The pretend agent, with what `Threads` needs beside it. Nothing changes in its memory. */
export const pretending = (dir: string, drivers = fakeDriver.layer) =>
  Layer.mergeAll(
    Accounts.layer(join(dir, 'accounts')),
    Layer.succeed(Memory, {
      check: () => Effect.succeed({ dir: '/memory', seen: {}, news: null }),
      leave: (_, seen) => Effect.succeed(seen),
      move: () => Effect.void,
      dirOf: () => Effect.succeed('/memory'),
      useClaudes: () => Effect.void,
    }),
    Images.layer(join(dir, 'images')),
  ).pipe(Layer.provideMerge(drivers))
