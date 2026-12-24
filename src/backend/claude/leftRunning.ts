import { Effect } from 'effect'

/**
 * Tells whether an agent has children that it didn't have when this was made. Those are commands it left running, such as
 * a dev server. What it has from the start are its MCP servers. When in doubt, it says so too.
 */
export const watchChildren = (children: Effect.Effect<ReadonlySet<number> | null>) =>
  Effect.map(children, (first) =>
    Effect.map(children, (now) => first === null || now === null || [...now].some((pid) => !first.has(pid))),
  )
