import { Cause, Option } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { describe, expect, it } from 'vitest'
import { partsOf } from '../src/backend/claude/contextParts.ts'
import { estimateParts } from '../src/renderer/contextParts.ts'
import { lastKnown, modelLists } from '../src/renderer/modelLists.ts'
import { type Account, AccountId, type Item, type ItemContent, ItemId } from '../src/shared/domain.ts'
import { clearedBy, GOES_ON, handOver, SUMMARISED, TAKES_OVER, TOOK_OVER } from '../src/shared/transcript.ts'

const row = (id: string, tokens: number, kind = 'used') => ({ id, name: id, tokens, kind })

describe('what fills the context of Claude', () => {
  const usage = {
    categories: [
      row('system_prompt', 3_000),
      row('mcp_tools', 900),
      row('mcp_tools_deferred', 90_000, 'deferred'),
      row('skills', 1_000),
      row('messages', 5_000),
      row('free_space', 190_000, 'free'),
      row('memory_files', 0),
    ],
    mcpTools: [
      { serverName: 'jira', tokens: 300, isLoaded: true },
      { serverName: 'jira', tokens: 200, isLoaded: true },
      { serverName: 'docs', tokens: 400 },
      { serverName: 'slack', tokens: 9_000, isLoaded: false },
    ],
    memoryFiles: [],
    skills: { skillFrontmatter: Array.from({ length: 10 }, (_, at) => ({ name: `skill-${at}`, tokens: 10 * at })) },
    messageBreakdown: {
      userMessageTokens: 100,
      assistantMessageTokens: 900,
      toolCallsByType: [{ name: 'Read', callTokens: 50, resultTokens: 2_950 }],
    },
  }

  it('is in order of size, without what is outside the window', () => {
    expect(partsOf(usage).map(({ name, tokens }) => [name, tokens])).toEqual([
      ['Conversation', 5_000],
      ['System prompt', 3_000],
      ['Skills', 1_000],
      ['MCP tools', 900],
    ])
  })

  it('tells what is in each part, the largest first and the rest in one', () => {
    const [conversation, , skills, tools] = partsOf(usage)
    expect(conversation?.inside).toEqual([
      { name: 'Read', tokens: 3_000 },
      { name: 'Added by Claude Code', tokens: 1_000 },
      { name: 'Its replies', tokens: 900 },
      { name: 'Your messages', tokens: 100 },
    ])
    expect(tools?.inside).toEqual([
      { name: 'jira', tokens: 500 },
      { name: 'docs', tokens: 400 },
    ])
    expect(skills?.inside).toHaveLength(8)
    expect(skills?.inside.at(-1)).toEqual({ name: '2 more', tokens: 30 })
  })

  it('knows a part that is new by the name Claude gives it', () => {
    expect(partsOf({ ...usage, categories: [{ name: 'Dreams', tokens: 5, kind: 'used' }] })).toEqual([
      { name: 'Dreams', tokens: 5, inside: [] },
    ])
  })
})

describe('what probably fills the context of Codex', () => {
  const items = (...contents: ReadonlyArray<ItemContent>): ReadonlyArray<Item> =>
    contents.map((content, at) => ({ id: ItemId.make(String(at)), status: 'completed', content }))
  const text = (tokens: number) => 'x'.repeat(4 * tokens)

  it('is counted from the chat, and the rest is what it starts with', () => {
    const chat = items(
      { _tag: 'UserMessage', text: text(100) },
      { _tag: 'Command', command: text(10), output: text(990) },
      { _tag: 'Notice', text: text(5_000) },
      { _tag: 'AgentMessage', text: text(400) },
    )
    expect(estimateParts(chat, 10_000).map(({ name, tokens }) => [name, tokens])).toEqual([
      ['Instructions, tools and thinking', 8_500],
      ['Commands and their output', 1_000],
      ['Its replies', 400],
      ['Your messages', 100],
    ])
  })

  it('leaves out what it no longer sees, and long output that it never saw', () => {
    for (const notice of [SUMMARISED.codex, clearedBy('codex')]) {
      const chat = items(
        { _tag: 'AgentMessage', text: text(50_000) },
        { _tag: 'Notice', text: notice },
        { _tag: 'Command', command: '', output: text(25_000) },
      )
      expect(estimateParts(chat, 12_000).map(({ tokens }) => tokens)).toEqual([10_000, 2_000])
    }
  })

  it('counts what another agent did before only as far as it was told', () => {
    const chat = items(
      { _tag: 'UserMessage', text: text(200) },
      { _tag: 'Notice', text: SUMMARISED.claude },
      { _tag: 'Command', command: text(100), output: text(9_000) },
      { _tag: 'UserMessage', text: text(50) },
      { _tag: 'Notice', text: `Codex ${TOOK_OVER}` },
      { _tag: 'AgentMessage', text: text(10) },
    )
    const told = Math.round(
      (handOver(chat.slice(0, 4), { from: null, to: 'codex', since: null })?.text.length ?? 0) / 4,
    )
    expect(told).toBeGreaterThan(300)
    expect(told).toBeLessThan(800)
    expect(estimateParts(chat, 5_000).map(({ name, tokens }) => [name, tokens])).toEqual([
      ['Instructions, tools and thinking', 4_940 - told],
      ['Conversation before it took over', told],
      ['Your messages', 50],
      ['Its replies', 10],
    ])
  })

  it('counts what an agent that came back knew, and what it was told of the time between', () => {
    const joined = { from: 'claude', to: 'codex', since: ItemId.make('1') } as const
    const chat = items(
      { _tag: 'UserMessage', text: text(200) },
      { _tag: 'Command', command: text(100), output: text(900) },
      { _tag: 'UserMessage', text: text(50) },
      { _tag: 'Notice', text: `Claude ${TAKES_OVER}`, joined: { from: 'codex', to: 'claude', since: null } },
      { _tag: 'Command', command: text(10), output: text(5_000) },
      { _tag: 'UserMessage', text: text(30) },
      { _tag: 'Notice', text: `Codex ${GOES_ON}`, joined },
      { _tag: 'AgentMessage', text: text(10) },
    )
    const told = Math.round((handOver(chat.slice(2, 6), joined)?.text.length ?? 0) / 4)
    expect(told).toBeLessThan(550)
    const [rest, ...parts] = estimateParts(chat, 5_000).map(({ name, tokens }) => [name, tokens])
    expect(rest?.[0]).toBe('Instructions, tools and thinking')
    expect(parts).toEqual([
      ['Commands and their output', 1_000],
      ['Conversation before it took over', told],
      ['Your messages', 230],
      ['Its replies', 10],
    ])
  })

  it('counts the messages before it took over from an agent that did nothing', () => {
    const joined = { from: 'claude', to: 'codex', since: null } as const
    const chat = items(
      { _tag: 'UserMessage', text: text(200) },
      { _tag: 'Notice', text: 'Used up' },
      { _tag: 'UserMessage', text: text(50) },
      { _tag: 'Notice', text: 'Codex takes over.', joined },
      { _tag: 'AgentMessage', text: text(10) },
    )
    expect(estimateParts(chat, 5_000).map(({ name, tokens }) => [name, tokens])).toEqual([
      ['Instructions, tools and thinking', 4_740],
      ['Your messages', 250],
      ['Its replies', 10],
    ])
  })

  it('goes on counting when the agent that was to take over never got the message', () => {
    const chat = items(
      { _tag: 'Command', command: text(100), output: text(900) },
      { _tag: 'UserMessage', text: text(50) },
      { _tag: 'Notice', text: `Claude ${TOOK_OVER}` },
      { _tag: 'UserMessage', text: text(50) },
      { _tag: 'AgentMessage', text: text(10) },
    )
    expect(estimateParts(chat, 5_000).map(({ name }) => name)).toEqual([
      'Instructions, tools and thinking',
      'Commands and their output',
      'Your messages',
      'Its replies',
    ])
  })

  it('never adds up to more than there is', () => {
    const chat = items({ _tag: 'AgentMessage', text: text(3_000) }, { _tag: 'UserMessage', text: text(1_000) })
    expect(estimateParts(chat, 2_000).map(({ tokens }) => tokens)).toEqual([1_500, 500])
  })
})

describe('the models to choose from', () => {
  const account = (id: string, provider: Account['provider']) =>
    ({ id: AccountId.make(id), provider, kind: 'own', name: 'Personal' }) as Account
  const claude = account('claude', 'claude')
  const local = account('local', 'local')
  const catalog = (models: ReadonlyArray<object>) => AsyncResult.success({ models, defaults: {} } as never)
  const shown = (of: AsyncResult.AsyncResult<never, unknown>, current = claude.id) =>
    modelLists([claude, local], new Map([[local.id, of]]), current).map((list) => list.account.id)

  it('have local ones only when there are any', () => {
    expect(shown(catalog([{ id: 'qwen' }]))).toEqual(['claude', 'local'])
    expect(shown(catalog([]))).toEqual(['claude'])
    expect(shown(AsyncResult.initial())).toEqual(['claude'])
    expect(shown(AsyncResult.fail('No local models found.'))).toEqual(['claude'])
  })

  it('stay when they can’t be read again, as old as they are', () => {
    const before = AsyncResult.success('list', { timestamp: 1 })
    const failed = AsyncResult.failureWithPrevious(Cause.fail('offline'), { previous: Option.some(before) })
    expect(lastKnown(failed)).toEqual(before)
    expect(lastKnown(AsyncResult.waiting(failed))).toEqual(AsyncResult.waiting(before))
    const none = AsyncResult.fail('offline')
    expect(lastKnown(none)).toBe(none)
  })

  it('say what is wrong with the local ones to a chat that uses them', () => {
    expect(shown(AsyncResult.fail('No local models found.'), local.id)).toEqual(['claude', 'local'])
  })
})
