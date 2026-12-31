import { legible } from '../shared/legible.ts'
import type { Sent } from '../shared/sent.ts'
import { ticketIn, ticketUrl } from '../shared/ticket.ts'
import { CHROME } from './claude/chrome.ts'
import { isGrave, partsOf } from './claude/held.ts'

/** The server of a connector's tool, and its own name there. Null for a tool of Claude's. */
export const partsIn = (name: string) => {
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

/** Of Jira's own format, only the words. */
const wordsIn = (value: unknown): string => {
  if (typeof value === 'string') return value
  if (!isRecord(value)) return ''
  if (typeof value.text === 'string') return value.text
  const parts = Array.isArray(value.content) ? value.content.map(wordsIn) : []
  return parts.join(value.type === 'paragraph' || value.type === 'heading' ? '' : '\n')
}
/** What a ticket's fields are set to: by name, or as a list. A name can be the one that people see: “Description”. */
const fieldsIn = (fields: unknown): Readonly<Record<string, unknown>> => {
  const all = Array.isArray(fields)
    ? fields.filter(isRecord).map(({ id, key, name, value }) => [id ?? key ?? name, value] as const)
    : Object.entries(isRecord(fields) ? fields : {})
  return Object.fromEntries(all.map(([name, value]) => [String(name).toLowerCase(), value]))
}

type Input = Readonly<Record<string, unknown>>
type Text = Pick<Sent, 'what'> & { readonly how?: Sent['how']; readonly title?: unknown; readonly text: unknown }
const comment = (input: Input): Text => ({
  what: 'comment',
  ...(input.commentId != null && { how: 'edited' as const }),
  text: input.commentBody,
})
/** The text that a call gave to others, by tool. */
const TEXTS = new Map<string, (input: Input) => Text>([
  ['slack_send_message', ({ message }) => ({ what: 'message', text: message })],
  ['slack_schedule_message', ({ message }) => ({ what: 'message', how: 'scheduled', text: message })],
  ['addOrEditJiraIssueComment', comment],
  ['addCommentToJiraIssue', comment],
  ['createJiraIssue', ({ description, summary }) => ({ what: 'ticket', title: summary, text: description })],
  [
    'editJiraIssue',
    (input) => {
      const { description, summary } = fieldsIn(input.fields)
      return { what: 'ticket', how: 'edited', title: summary, text: description }
    },
  ],
])

/** Where Slack says that a message is. Null when it could be one that the text itself names. */
const slackUrl = (output: string, text: string) => {
  const [url, other] = new Set(
    output.match(/https:\/\/[\w-]+(?:\.[\w-]+)*\.slack\.com\/archives\/[\w/]+(?:\?[\w=&.-]+)?/g),
  )
  return url === undefined || other !== undefined || text.includes(url) ? null : url
}

/** What a call that went well gave to other people. `ticketAddress`: where the project's tickets are. */
export const sentBy = (tool: string, input: unknown, output: string, ticketAddress: string | null): Sent | null => {
  const textOf = TEXTS.get(tool)
  if (!textOf || !isRecord(input)) return null
  const { how, what, ...rest } = textOf(input)
  const [title, text] = [rest.title, rest.text].map((it) => legible(wordsIn(it).replaceAll('\r\n', '\n')))
  // Such as a new label.
  if (!title?.trim() && !text?.trim()) return null
  // A new ticket has none before.
  const named = typeof input.issueIdOrKey === 'string' ? input.issueIdOrKey : /"key"\s*:\s*"([^"]+)"/.exec(output)?.[1]
  const key = what === 'message' ? null : ticketIn(named ?? '')
  const url =
    what === 'message'
      ? slackUrl(output, text ?? '')
      : key !== null && ticketAddress !== null
        ? ticketUrl(ticketAddress, key)
        : null
  return {
    _tag: 'Sent',
    what,
    ...(how && { how }),
    ...(key !== null && { on: key }),
    ...(title?.trim() && { title }),
    text: text ?? '',
    ...(url !== null && { url }),
  }
}

/** What others get in the user's name. */
const SPEAKS = /^(send|post|reply|respond|comment|invite|share|forward|notify|email|tweet)$/i
const READS = /^(get|list|read|search|find|fetch|view|show|describe)$/i
/** The same as a push, a pull request or a review of `gh`, or a message by another name. */
const WRITES_THERE = /(create|open|update)_?(pull|merge)_?request|create_or_update_file|review_write|add_?message$/i
/** Whether a connector's tool waits while nobody is there. Its own name isn't about what it does. */
export const isHeldTool = (name: string) => {
  const { server, tool } = partsIn(name) ?? {}
  if (tool === undefined) return false
  // It is signed in as the user, and no name tells what a click there does.
  if (server === CHROME) return true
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
