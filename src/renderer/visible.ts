import { Effect, Queue, Stream } from 'effect'

/** How long a window may be covered before what it shows is no longer kept up to date. */
const COVERED = '2 seconds'

/** Whether somebody can see the window: now, and after every change of that. */
const visibility = Stream.callback<boolean>((queue) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const tell = () => Queue.offerUnsafe(queue, document.visibilityState === 'visible')
      document.addEventListener('visibilitychange', tell)
      tell()
      return tell
    }),
    (tell) => Effect.sync(() => document.removeEventListener('visibilitychange', tell)),
  ),
)

/** Runs a stream only while the window can be seen, and from its start each time that begins again. */
export const whileVisible = <A, E, R>(stream: Stream.Stream<A, E, R>) =>
  visibility.pipe(
    Stream.switchMap((isVisible) =>
      Stream.fromEffect(isVisible ? Effect.succeed(true) : Effect.delay(Effect.succeed(false), COVERED)),
    ),
    Stream.changes,
    Stream.switchMap((isVisible) => (isVisible ? stream : Stream.never)),
  )
