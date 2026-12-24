import { Effect } from 'effect'

/** Only so that a test which waits for ever says where. Long, as anything takes seconds on a busy Mac. */
export const soon = Effect.timeout('30 seconds')
