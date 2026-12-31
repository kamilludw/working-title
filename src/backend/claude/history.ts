import { createReadStream, existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import {
  deleteSession,
  forkSession,
  getSessionInfo,
  getSessionMessages,
  listSessions,
  resolveSettings,
  type SDKMessage,
  type SDKSessionInfo,
  type SessionMessage,
  tagSession,
} from '@anthropic-ai/claude-agent-sdk'
import { Schema } from 'effect'
import { ApprovalId, type Item, ItemId } from '../../shared/domain.ts'
import { reported } from '../../shared/findings.ts'
import { ConversationId } from '../../shared/rpc/bringIn.ts'
import { type Places, placeOf } from '../bringIn/places.ts'
import { allSaid } from '../bringIn/said.ts'
import { shorten } from '../bringIn/shorten.ts'
import type { Adopted, Cut, Kept } from '../Driver.ts'
import { makeConversation, proposalOf } from './translate.ts'

/** What tells the app's copies from the conversations that the user began in a terminal. */
const TAG = 'hearthside'

const isId = Schema.is(ConversationId)
const titleOf = ({ customTitle, summary }: SDKSessionInfo) => customTitle ?? summary

/**
 * The conversations in all folders, newest first, without those that the app or another program began. Where Claude
 * keeps them is up to `CLAUDE_CONFIG_DIR` of the process.
 */
export const listConversations = async (): Promise<ReadonlyArray<Kept>> => {
  const found = await listSessions({ includeProgrammatic: false })
  const kept = new Map(
    found.flatMap((session): ReadonlyArray<[string, Kept]> => {
      const { archived, cwd, lastModified: at, sessionId: id, tag } = session
      if (archived || tag === TAG || !cwd || !isId(id)) return []
      return [[id, { id, title: titleOf(session), cwd, at }]]
    }),
  )
  return [...kept.values()].toSorted((a, b) => b.at - a.at)
}

/** What was said in one, for as far as it can be read. */
export const hear = async (id: ConversationId) => {
  try {
    return allSaid(itemsOf(await getSessionMessages(id)))
  } catch {
    return []
  }
}

/** Copies a conversation, which another Claude may be busy with, and tells what is in the copy. Null when it is gone. */
export const adopt = async (id: ConversationId, places: Places): Promise<Adopted | null> => {
  const info = await getSessionInfo(id)
  const cwd = info?.cwd ? placeOf(info.cwd, places) : null
  if (!info || cwd === null) return null
  const title = titleOf(info)
  const { sessionId } = await forkSession(id, { title })
  await tagSession(sessionId, TAG)
  const items = itemsOf(await getSessionMessages(sessionId))
  return { providerThreadId: sessionId, cwd, title, items: shorten(items, 'Claude') }
}

/**
 * Copies what came before a message that the app sent. Null when there is nothing before it. Looks in all folders: one
 * that was brought in may be kept under another than its chat's.
 */
export const copyUpTo = async ({ message, providerThreadId: id }: Cut): Promise<string | null> => {
  const messages = await getSessionMessages(id)
  const at = messages.findIndex(({ uuid }) => uuid === message)
  if (at === 0) return null
  const before = messages[at - 1]
  if (before) return copy(id, before.uuid)
  // Of a conversation that was summarised only what came after that is told, but what came before can be copied.
  const more = await copy(id, message)
  try {
    const last = (await getSessionMessages(more)).at(-2)
    return last ? await copy(more, last.uuid) : null
  } finally {
    await deleteSession(more)
  }
}
const copy = async (id: string, upToMessageId: string) => {
  const { sessionId } = await forkSession(id, { upToMessageId })
  await tagSession(sessionId, TAG)
  return sessionId
}

/**
 * Gives those that were quiet since then a new date, as Claude deletes by that. Not where the user has said how long
 * Claude keeps them. One that is gone or can't be read doesn't hold up the others.
 */
export const keep = async (ids: ReadonlyArray<string>, quietSince: number) => {
  for (const id of ids)
    try {
      const info = await getSessionInfo(id)
      if (!info || info.lastModified > quietSince) continue
      const { effective } = await resolveSettings({ cwd: info.cwd ?? homedir() })
      if (effective.cleanupPeriodDays === undefined) await tagSession(id, TAG)
    } catch {}
}

/**
 * The entry just before the message with a step. Null when the conversation doesn't have it. From the file itself: the
 * SDK leaves out what isn't a message, and gives one that came while Claude worked an id that can't be gone back to.
 */
export const entryBefore = async (id: string, step: string): Promise<string | null> => {
  const projects = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects')
  const folders = await readdir(projects).catch(() => [])
  const file = folders.map((folder) => join(projects, folder, `${id}.jsonl`)).find((path) => existsSync(path))
  if (file === undefined) return null
  /** Each block of a message is an entry of its own. */
  const before = new Map<string, string | null>()
  for await (const line of createInterface({ input: createReadStream(file), crlfDelay: Number.POSITIVE_INFINITY })) {
    if (!line.includes('"assistant"')) continue
    const { message, parentUuid = null, type } = parsed(line)
    if (type !== 'assistant' || message?.id === undefined) continue
    if (!before.has(message.id)) before.set(message.id, parentUuid)
    if (blocksOf(message).some((block) => block.type === 'tool_use' && block.id === step))
      return before.get(message.id) ?? null
  }
  return null
}
interface Entry {
  readonly type?: string
  readonly parentUuid?: string | null
  readonly message?: { readonly id?: string }
}
/** The last line may still be on its way. */
const parsed = (line: string): Entry => {
  try {
    return JSON.parse(line)
  } catch {
    return {}
  }
}

/** What Claude Code itself puts in the user's messages, for Claude to read. */
const FOR_CLAUDE =
  /^\s*(<(local-command|bash-std|task-notification|system-reminder|ide_)|\[Request interrupted by user)/
const COMMAND = /<command-name>(.*?)<\/command-name>/s
const ARGUMENTS = /<command-args>(.*?)<\/command-args>/s
const SHELL = /^<bash-input>(.*)<\/bash-input>$/s
const REFUSED = "The user doesn't want to"

const textOf = (text: string) => {
  const command = COMMAND.exec(text)?.[1]
  if (command !== undefined) return `${command} ${ARGUMENTS.exec(text)?.[1] ?? ''}`.trim()
  return FOR_CLAUDE.test(text) ? '' : text.replace(SHELL, '!$1').trim()
}

type Block = { readonly type?: unknown } & Readonly<Record<string, unknown>>
const blocksOf = (message: unknown): ReadonlyArray<Block> => {
  const content = (message as { readonly content?: unknown } | null)?.content
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  return Array.isArray(content) ? content : []
}
const saidIn = (blocks: ReadonlyArray<Block>) =>
  blocks
    .map(({ text, type }) => (type === 'image' ? '[image]' : type === 'text' ? textOf(String(text)) : ''))
    .filter(Boolean)
    .join('\n\n')

/** More than the SDK's types admit to. Not everything under the name of the user is the user's. */
interface Told extends SessionMessage {
  readonly timestamp?: string
  readonly isCompactSummary?: boolean
  readonly origin?: { readonly kind: string }
}

/** The transcript of a conversation that Claude kept. */
export const itemsOf = (messages: ReadonlyArray<Told>): ReadonlyArray<Item> => {
  const plans = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'plans')
  const conversation = makeConversation('', [], plans, true)
  const items = new Map<ItemId, Item>()
  const add = (told: Item, { timestamp = '' }: Told) => {
    for (const item of reported([...items.values()], told)) {
      const at = items.get(item.id)?.at ?? Date.parse(timestamp)
      items.set(item.id, { ...item, ...(!Number.isNaN(at) && { at }) })
    }
  }
  for (const message of messages) {
    const blocks = blocksOf(message.message)
    if (message.isCompactSummary) {
      const text = 'Claude summarised the conversation before this to free up space.'
      add({ id: ItemId.make(message.uuid), status: 'completed', content: { _tag: 'Notice', text } }, message)
      continue
    }
    const isUser = message.type === 'user' && message.parent_tool_use_id === null
    const said = isUser && (message.origin?.kind ?? 'human') === 'human' ? saidIn(blocks) : ''
    if (said !== '')
      add({ id: ItemId.make(message.uuid), status: 'completed', content: { _tag: 'UserMessage', text: said } }, message)
    for (const { content, is_error, tool_use_id: id } of blocks)
      if (is_error && typeof id === 'string' && String(content).startsWith(REFUSED))
        conversation.declined(ApprovalId.make(id))
    const events = conversation.receive({
      ...message,
      message: { ...(message.message as object), content: blocks },
    } as unknown as SDKMessage)
    const proposals = blocks.map(({ id, input, name }) => proposalOf(String(name), input, String(id)))
    for (const event of [...events, ...proposals]) if (event?._tag === 'ItemUpdated') add(event.item, message)
  }
  return [...items.values()].filter(({ content }) => !('text' in content) || content.text !== '')
}
