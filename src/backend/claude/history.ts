import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  deleteSession,
  forkSession,
  getSessionInfo,
  getSessionMessages,
  listSessions,
  type SDKMessage,
  type SDKSessionInfo,
  type SessionMessage,
  tagSession,
} from '@anthropic-ai/claude-agent-sdk'
import { Schema } from 'effect'
import { ApprovalId, type Item, ItemId } from '../../shared/domain.ts'
import { type Conversation, ConversationId } from '../../shared/rpc/bringIn.ts'
import { shorten } from '../bringIn/shorten.ts'
import type { Adopted, Cut } from '../Driver.ts'
import { makeConversation, proposalOf } from './translate.ts'

/** What tells the app's copies from the conversations that the user began in a terminal. */
const TAG = 'hearthside'
const MOST = 500

const isId = Schema.is(ConversationId)
const titleOf = ({ customTitle, summary }: SDKSessionInfo) => customTitle ?? summary

/**
 * The conversations in these folders, newest first, without those that the app or another program began. Where Claude
 * keeps them is up to `CLAUDE_CONFIG_DIR` of the process.
 */
export const listConversations = async (folders: ReadonlyArray<string>): Promise<ReadonlyArray<Conversation>> => {
  const found = await Promise.all(
    folders.map((dir) => listSessions({ dir, includeWorktrees: false, includeProgrammatic: false, limit: MOST })),
  )
  const kept = new Map(
    found.flat().flatMap((session): ReadonlyArray<[string, Conversation]> => {
      const { archived, cwd, lastModified: at, sessionId: id, tag } = session
      if (archived || tag === TAG || !cwd || !folders.includes(cwd) || !isId(id)) return []
      return [[id, { id, title: titleOf(session), cwd, at }]]
    }),
  )
  return [...kept.values()].toSorted((a, b) => b.at - a.at).slice(0, MOST)
}

/** Copies a conversation, which another Claude may be busy with, and tells what is in the copy. Null when it is gone. */
export const adopt = async (id: ConversationId, folders: ReadonlyArray<string>): Promise<Adopted | null> => {
  for (const dir of folders) {
    const info = await getSessionInfo(id, { dir })
    if (!info?.cwd || !folders.includes(info.cwd)) continue
    const title = titleOf(info)
    const { sessionId } = await forkSession(id, { dir: info.cwd, title })
    await tagSession(sessionId, TAG, { dir: info.cwd })
    const items = itemsOf(await getSessionMessages(sessionId, { dir: info.cwd }))
    return { providerThreadId: sessionId, cwd: info.cwd, title, items: shorten(items, 'Claude') }
  }
  return null
}

/** Copies what came before a message that the app sent. Null when there is nothing before it. */
export const copyUpTo = async ({ message, providerThreadId: id }: Cut, dir: string): Promise<string | null> => {
  const messages = await getSessionMessages(id, { dir })
  const at = messages.findIndex(({ uuid }) => uuid === message)
  if (at === 0) return null
  const before = messages[at - 1]
  if (before) return copy(id, dir, before.uuid)
  // Of a conversation that was summarised only what came after that is told, but what came before can be copied.
  const more = await copy(id, dir, message)
  try {
    const last = (await getSessionMessages(more, { dir })).at(-2)
    return last ? await copy(more, dir, last.uuid) : null
  } finally {
    await deleteSession(more, { dir })
  }
}
const copy = async (id: string, dir: string, upToMessageId: string) => {
  const { sessionId } = await forkSession(id, { dir, upToMessageId })
  await tagSession(sessionId, TAG, { dir })
  return sessionId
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
  const add = (item: Item, { timestamp = '' }: Told) => {
    const at = items.get(item.id)?.at ?? Date.parse(timestamp)
    items.set(item.id, { ...item, ...(!Number.isNaN(at) && { at }) })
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
