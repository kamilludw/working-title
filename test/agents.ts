import { join } from 'node:path'
import { Effect, Layer } from 'effect'
import { Accounts } from '../src/backend/Accounts.ts'
import { Drivers } from '../src/backend/Driver.ts'
import * as fakeDriver from '../src/backend/fakeDriver.ts'
import { Images } from '../src/backend/Images.ts'
import { Memory } from '../src/backend/Memory.ts'

const UNCHANGED: Memory['Service'] = {
  check: () => Effect.succeed({ dir: '/memory', seen: {}, news: null }),
  leave: () => Effect.succeed((seen) => seen),
  move: () => Effect.void,
  dirOf: () => Effect.succeed('/memory'),
  useClaudes: () => Effect.void,
}

/** The pretend agent, with what `Threads` needs beside it. Unless told otherwise nothing changes in its memory. */
export const pretending = (dir: string, drivers = fakeDriver.layer, memory = UNCHANGED) =>
  Layer.mergeAll(
    Accounts.layer(join(dir, 'accounts')),
    Layer.succeed(Memory, memory),
    Images.layer(join(dir, 'images')),
  ).pipe(Layer.provideMerge(drivers))

/** The same on a plan whose week is used as the test says, also later on. `model`: one whose own week is used up. */
export const pretendingIn =
  (week: { readonly percent: number; readonly resetsAt: number | null; readonly model?: string | undefined }) =>
  (dir: string) =>
    pretending(
      dir,
      Layer.effect(
        Drivers,
        Effect.map(Drivers, (all) => {
          const usage = () =>
            Effect.sync(() => {
              const { model, percent, resetsAt } = week
              const all = { period: 'Week', model: null, percent, resetsAt }
              return { limits: [all, ...(model ? [{ ...all, model, percent: 100 }] : [])], allowed: true }
            })
          return { ...all, claude: { ...all.claude, usage }, codex: { ...all.codex, usage } }
        }),
      ).pipe(Layer.provide(fakeDriver.layer)),
    )
