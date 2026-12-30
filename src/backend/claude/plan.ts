import { Option, Schema } from 'effect'
import type { PlanStep } from '../../shared/domain.ts'
import { afterCall, STEPS_CALL, type Steps } from '../appTools/steps.ts'

const { Array: List, Literals, String: Str, Struct, optionalKey } = Schema
const Status = Literals(['pending', 'in_progress', 'completed'])
const TodoWrite = Struct({ todos: List(Struct({ content: Str, status: Status })) })
const TaskCreate = Struct({ subject: Str })
const TaskCreated = Struct({ task: Struct({ id: Str }) })
const TaskUpdate = Struct({
  taskId: Str,
  subject: optionalKey(Str),
  status: optionalKey(Literals([...Status.literals, 'deleted'])),
})
const TaskUpdated = Struct({ success: Schema.Literal(true) })
const TaskList = Struct({ tasks: List(Struct({ id: Str, subject: Str, status: Status })) })

const parse = <A>(schema: Schema.Decoder<A>, value: unknown) =>
  Schema.decodeUnknownOption(schema)(value).pipe(Option.getOrNull)

const TOOLS = [STEPS_CALL, 'TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList']
export const isPlanTool = (name: string) => TOOLS.includes(name)

/**
 * Claude's own list of what it has to do. It tells it with the app's tool. Older models may have tools of their own:
 * the whole list at once (`TodoWrite`), or one task at a time, with an id that only the result has.
 */
export const makePlan = () => {
  const steps = new Map<string, { readonly text: string; readonly status: typeof Status.Type }>()

  let told: Steps | null = null
  const setTold = (next: Steps) => {
    told = next
    steps.clear()
    for (const [at, text] of next.texts.entries())
      steps.set(`${at}`, { text, status: at < next.done ? 'completed' : at === next.done ? 'in_progress' : 'pending' })
  }

  /** False when it isn't understood. */
  const read = (tool: string, input: unknown, result: unknown): boolean => {
    switch (tool) {
      case STEPS_CALL: {
        const next = afterCall(told, input).steps
        if (next && next !== told) setTold(next)
        return true
      }
      case 'TodoWrite': {
        const list = parse(TodoWrite, input)
        if (!list) return false
        steps.clear()
        for (const [index, { content: text, status }] of list.todos.entries()) steps.set(`${index}`, { text, status })
        return true
      }
      case 'TaskCreate': {
        const [task, created] = [parse(TaskCreate, input), parse(TaskCreated, result)]
        if (!task || !created) return false
        steps.set(created.task.id, { text: task.subject, status: 'pending' })
        return true
      }
      case 'TaskUpdate': {
        const update = parse(TaskUpdate, input)
        if (!update || !parse(TaskUpdated, result)) return false
        const step = steps.get(update.taskId)
        // From before this process, which knows no more than its id.
        if (!step) return true
        const { status = step.status, subject: text = step.text, taskId } = update
        if (status === 'deleted') steps.delete(taskId)
        else steps.set(taskId, { text, status })
        return true
      }
      case 'TaskList': {
        const list = parse(TaskList, result)
        if (!list) return false
        steps.clear()
        for (const { id, status, subject: text } of list.tasks) steps.set(id, { text, status })
        return true
      }
      default:
        return false
    }
  }
  return {
    read,
    steps: (): ReadonlyArray<PlanStep> =>
      [...steps.values()].map(({ status, text }) => ({ text, status: status === 'in_progress' ? 'running' : status })),
    /** Ticks off the last step, which Claude can't tell of any more. False when that isn't what it was at. */
    finish: () => {
      if (told === null || told.done !== told.texts.length - 1) return false
      setTold({ ...told, done: told.done + 1 })
      return true
    },
    /** A plan that is done has nothing to do with the next one. */
    forgetFinished: () => {
      if ([...steps.values()].every(({ status }) => status === 'completed')) steps.clear()
    },
  }
}
