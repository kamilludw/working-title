import { Option, Schema } from 'effect'
import type { Workflow } from '../../shared/workflow.ts'

const { Number: Num, String: Str, Struct, optionalKey } = Schema
const decode = <A>(schema: Schema.Decoder<A>) => {
  const read = Schema.decodeUnknownOption(schema)
  return (value: unknown) => read(value).pipe(Option.getOrNull)
}

/** How far each agent of a workflow is. All of this is missing from the SDK's types. */
const progress = decode(Struct({ workflow_progress: Schema.Array(Schema.Unknown) }))
const phase = decode(Struct({ type: Schema.Literal('workflow_phase'), index: Num, title: Str }))
const agent = decode(
  Struct({
    type: Schema.Literal('workflow_agent'),
    label: Str,
    phaseIndex: optionalKey(Num),
    state: Str,
    /** Without it, the agent waits for its turn. */
    startedAt: optionalKey(Num),
    lastToolSummary: optionalKey(Str),
    error: optionalKey(Str),
    /** With one of these, it was stopped. Its state then says that it failed. */
    skipped: optionalKey(Schema.Unknown),
    endedWithRun: optionalKey(Schema.Unknown),
  }),
)

/** With 300 agents, each list is 115 KB, and there can be thousands. So only what is shown is kept. */
const short = (text: string, most: number) => text.slice(0, most).toWellFormed().replace(/\s+/g, ' ').trim()

/** Null without a list, or while no agent is in it. */
export const phasesIn = (message: unknown): Workflow['phases'] | null => {
  const list = progress(message)?.workflow_progress ?? []
  const titles = new Map(list.flatMap((it) => phase(it) ?? []).map(({ index, title }) => [index, short(title, 100)]))
  const agents = list.flatMap((it) => agent(it) ?? [])
  if (agents.length === 0) return null
  const indexes = [...new Set(agents.map(({ phaseIndex }) => phaseIndex ?? 0))].toSorted((a, b) => a - b)
  return indexes.map((index) => {
    const of = { done: [] as string[], stopped: [] as string[], waiting: [] as string[] }
    const failed: Array<{ name: string; why: string }> = []
    const running: Array<{ name: string; since: number; now?: string }> = []
    for (const it of agents) {
      if ((it.phaseIndex ?? 0) !== index) continue
      const name = short(it.label, 100)
      const now = short(it.lastToolSummary ?? '', 200)
      if (it.skipped || it.endedWithRun) of.stopped.push(name)
      else if (it.state === 'done') of.done.push(name)
      else if (it.state === 'error') failed.push({ name, why: short(it.error ?? '', 300) })
      else if (it.startedAt === undefined) of.waiting.push(name)
      else running.push({ name, since: it.startedAt, ...(now && { now }) })
    }
    return { name: titles.get(index) ?? null, ...of, failed, running }
  })
}

/** Why the script broke, without where in it. */
export const errorIn = (summary: string) =>
  short((summary.split('\n', 1)[0] ?? '').replace(/^Dynamic workflow ".*" failed: /, ''), 300)
