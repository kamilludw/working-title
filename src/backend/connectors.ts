import { isGrave, partsOf } from './claude/held.ts'

/** The server of a connector's tool, and its own name there. Null for a tool of Claude's. */
const partsIn = (name: string) => {
  const [, server, tool] = /^mcp__(.+?)__(.+)$/.exec(name) ?? []
  return server !== undefined && tool !== undefined ? { server, tool } : null
}

/** Tools that send a message, and where its text is. The user can correct it on the card. */
const MESSAGES = new Map([
  ['slack_send_message', { title: 'Send this Slack message?', field: 'message' }],
  ['slack_schedule_message', { title: 'Schedule this Slack message?', field: 'message' }],
  // Gmail's, and any others of that name with a `body`.
  ['send_message', { title: 'Send this message?', field: 'body' }],
  ['reply', { title: 'Send this message?', field: 'body' }],
])
/** With these the text that is read is another one: HTML, or a draft that isn't in the call. */
const OTHER_TEXTS = ['htmlBody', 'draftId']

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** On one line, so that no value can pass for another field. */
const isPlain = (value: unknown): value is string => typeof value === 'string' && !/[\n\r]/.test(value)
const OF_FILE = new Set(['filename', 'mimeType', 'content'])
const fileName = (file: unknown) =>
  isRecord(file) && isPlain(file.filename) && Object.keys(file).every((key) => OF_FILE.has(key)) ? file.filename : null
const shown = (name: string, value: unknown): string => {
  if (isPlain(value)) return value
  const all = Array.isArray(value) && value.length > 0 ? value : []
  const names = name === 'attachments' ? all.map(fileName) : all
  return names.length > 0 && names.every(isPlain) ? names.join(', ') : JSON.stringify(value)
}

export interface OutgoingMessage {
  readonly title: string
  /** All else that the call says, a line for each. */
  readonly about: string
  readonly text: string
  /** The call with another text. */
  readonly withText: (text: string) => Record<string, unknown>
}
/** The message that a call sends to others. Null for any other call, and for one that can't be read. */
export const messageIn = (tool: string, input: unknown): OutgoingMessage | null => {
  const message = MESSAGES.get(tool)
  if (!message || !isRecord(input) || OTHER_TEXTS.some((name) => name in input)) return null
  const { field, title } = message
  const text = input[field]
  if (typeof text !== 'string' || text.trim() === '') return null
  const others = Object.entries(input).filter(([name]) => name !== field)
  const about = others.map(([name, value]) => `${isPlain(name) ? name : JSON.stringify(name)}: ${shown(name, value)}`)
  return { title, about: about.join('\n'), text, withText: (text) => ({ ...input, [field]: text }) }
}
/** The same for a tool as Claude names it. */
export const claudesMessageIn = (name: string, input: unknown): OutgoingMessage | null => {
  const parts = partsIn(name)
  const message = parts && messageIn(parts.tool, input)
  return message && { ...message, about: [message.about, `connector: ${parts.server}`].filter(Boolean).join('\n') }
}

/** What others get in the user's name. */
const SPEAKS = /^(send|post|reply|respond|comment|invite|share|forward|notify|email|tweet)$/i
const READS = /^(get|list|read|search|find|fetch|view|show|describe)$/i
/** The same as a push, a pull request or a review of `gh`, or a message by another name. */
const WRITES_THERE = /(create|open|update)_?(pull|merge)_?request|create_or_update_file|review_write|add_?message$/i
/** Whether a connector's tool waits while nobody is there. Its own name isn't about what it does. */
export const isHeldTool = (name: string) => {
  const tool = partsIn(name)?.tool
  if (tool === undefined) return false
  if (MESSAGES.has(tool)) return true
  const parts = partsOf(tool)
  const [first = ''] = parts.filter((part) => READS.test(part) || isGrave(part))
  if (READS.test(first) && !parts.includes('and')) return false
  return (
    isGrave(tool) ||
    WRITES_THERE.test(tool) ||
    (parts.some((part) => SPEAKS.test(part)) && !parts.some((part) => READS.test(part)))
  )
}
