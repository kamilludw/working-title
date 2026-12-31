import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getSessionMessages } from '@anthropic-ai/claude-agent-sdk'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Exit, Layer, Queue, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { bringInHandlers } from '../src/backend/bringIn/handlers.ts'
import { placeOf } from '../src/backend/bringIn/places.ts'
import { allSaid, hear, placeOfWords } from '../src/backend/bringIn/said.ts'
import { shorten } from '../src/backend/bringIn/shorten.ts'
import { listConversations as askForConversations, forget, keep } from '../src/backend/claude/askHistory.ts'
import * as Claude from '../src/backend/claude/history.ts'
import { makeSearch } from '../src/backend/claude/search.ts'
import * as AppServer from '../src/backend/codex/AppServer.ts'
import * as Codex from '../src/backend/codex/history.ts'
import * as CodexSearch from '../src/backend/codex/search.ts'
import type { ProviderError } from '../src/backend/Driver.ts'
import { Exec } from '../src/backend/Exec.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { Store } from '../src/backend/Store.ts'
import { Threads } from '../src/backend/Threads.ts'
import { AccountId, type Item, ItemId, type ThreadId } from '../src/shared/domain.ts'
import { ConversationId } from '../src/shared/rpc/bringIn.ts'
import { pretending } from './agents.ts'

const folder = Effect.acquireRelease(
  Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'bring-')))),
  (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
)
const uuid = (number: number) => ConversationId.make(`00000000-0000-4000-8000-${String(number).padStart(12, '0')}`)
const summary = (items: ReadonlyArray<Item>) =>
  items.map(({ content, status }) => {
    const text = 'text' in content ? content.text : 'output' in content ? content.output : ''
    return `${content._tag} ${status} ${text}`.trim()
  })

const only = (folder: string) => ({ own: [folder], worktrees: [], others: [] })

it('gives a conversation to the project whose folder is nearest, and to its worktree', () => {
  const places = {
    own: ['/code', '/private/code'],
    worktrees: ['/code/.claude/worktrees/blue', '/code-red'],
    others: ['/code/api', '/code/.claude/worktrees/blue', '/'],
  }
  const at = (cwd: string) => placeOf(cwd, places)
  assert.strictEqual(at('/code'), '/code')
  assert.strictEqual(at('/private/code/web'), '/private/code')
  assert.strictEqual(at('/code/.claude/worktrees/gone/web'), '/code')
  assert.strictEqual(at('/code/.claude/worktrees/blue/web'), '/code/.claude/worktrees/blue')
  assert.strictEqual(at('/code-red/web'), '/code-red')
  for (const other of ['/code/api', '/code/api/src', '/code-reddish', '/elsewhere']) assert.isNull(at(other))
})

describe('shortening', () => {
  const item = (name: string, tag: 'UserMessage' | 'AgentMessage', text = name): Item => ({
    id: ItemId.make(name),
    status: 'completed',
    content: { _tag: tag, text },
  })
  const turns = (count: number, text?: string) =>
    Array.from({ length: count }, (_, turn) => [
      item(`q${turn}`, 'UserMessage'),
      item(`a${turn}`, 'AgentMessage', text),
      item(`b${turn}`, 'AgentMessage'),
    ]).flat()

  it('leaves a short one alone', () => {
    const items = turns(3)
    assert.strictEqual(shorten(items, 'Claude'), items)
    assert.deepStrictEqual(shorten([], 'Claude'), [])
  })

  it('begins at a message of the user, and says that there was more', () => {
    const [notice, first, ...rest] = shorten(turns(400), 'Claude')
    assert.deepInclude(notice?.content, { text: 'Earlier messages are left out here. Claude still has them.' })
    assert.strictEqual(first?.content._tag, 'UserMessage')
    assert.strictEqual(rest.at(-1)?.id, 'b399')
    assert.isAtMost(rest.length, 500)
    assert.strictEqual(shorten(turns(2), 'Codex', true)[0]?.content._tag, 'Notice')
  })

  it('counts long texts, but always has the last one', () => {
    assert.isBelow(shorten(turns(100, 'x'.repeat(100_000)), 'Claude').length, 70)
    const [, last, ...none] = shorten([item('q', 'UserMessage'), item('a', 'AgentMessage', 'x'.repeat(3e6))], 'Claude')
    assert.deepStrictEqual([last?.id, none], ['a', []])
  })
})

describe('Claude', () => {
  /** Writes a conversation as Claude Code does. */
  const write = (home: string, cwd: string, number: number, entries: ReadonlyArray<object>, entrypoint = 'cli') => {
    const dir = join(home, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'))
    mkdirSync(dir, { recursive: true })
    let parentUuid: string | null = null
    const lines = entries.map((entry, index) => {
      const line = {
        ...{ parentUuid, isSidechain: false, userType: 'external', cwd, sessionId: uuid(number), version: '2.1.354' },
        ...{ entrypoint, uuid: uuid(number * 1000 + index), timestamp: new Date(1e12 + index * 1000).toISOString() },
        ...entry,
      }
      parentUuid = line.uuid
      return JSON.stringify(line)
    })
    const file = join(dir, `${uuid(number)}.jsonl`)
    writeFileSync(file, `${lines.join('\n')}\n`)
    return file
  }
  /** The worker has an environment of its own for this. */
  const homeIs = (home: string) =>
    Effect.acquireRelease(
      Effect.sync(() => (process.env.CLAUDE_CONFIG_DIR = home)),
      () => Effect.sync(() => delete process.env.CLAUDE_CONFIG_DIR),
    )
  const user = (content: unknown, more = {}) => ({ type: 'user', message: { role: 'user', content }, ...more })
  const claude = (...content: ReadonlyArray<object>) => ({
    type: 'assistant',
    message: { id: 'm', type: 'message', role: 'assistant', model: 'x', content, usage: {} },
  })
  const text = (text: string) => ({ type: 'text', text })
  const bash = (id: string, command: string) => ({ type: 'tool_use', id, name: 'Bash', input: { command } })
  const result = (id: string, content: string, is_error = false) =>
    user([{ type: 'tool_result', tool_use_id: id, content, is_error }])

  it.live('lists what began elsewhere, and copies one without touching it', () =>
    Effect.gen(function* () {
      const dir = yield* folder
      const [shop, other, home] = ['shop', 'other', 'home'].map((name) => join(dir, name)) as [
        ...[string, string, string],
      ]
      for (const path of [shop, other]) mkdirSync(path)
      const file = write(home, shop, 1, [
        user('Fix the price'),
        claude(text('Looking.'), bash('t1', 'ls')),
        result('t1', 'README.md'),
        claude({ type: 'thinking', thinking: '' }, bash('t2', 'rm x')),
        result('t2', "The user doesn't want to proceed with this tool use.", true),
        user('Caveat', { isMeta: true }),
        user('<command-name>/review</command-name>\n<command-args>12</command-args>'),
        user('<local-command-stdout>ok</local-command-stdout>'),
        user('<task-notification>x</task-notification>', { origin: { kind: 'task-notification' } }),
        claude({ type: 'tool_use', id: 't3', name: 'ExitPlanMode', input: { plan: 'Do it' } }),
        user([text('[Request interrupted by user]')]),
        user([text('look'), { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aaaa' } }]),
        claude({ type: 'thinking', thinking: 'Slow.', signature: btoa('\x12\x20xnarrationx') }),
        claude(bash('t4', 'sleep 9')),
      ])
      write(home, shop, 2, [user('ours'), claude(text('x'))], 'sdk-ts')
      write(home, other, 3, [user('elsewhere')])
      const [api, gone] = [join(shop, 'packages/api'), join(shop, '.claude/worktrees/prices')]
      write(home, api, 4, [user('In a subfolder')])
      write(home, gone, 5, [
        user('In a worktree that is gone'),
        claude(text('Yes.')),
        user('And?'),
        claude(text('No.')),
      ])
      yield* homeIs(home)
      const list = Effect.promise(() => Claude.listConversations())
      const listed = yield* list
      assert.deepStrictEqual(
        listed.map(({ cwd, id, title }) => ({ cwd, id, title })).toSorted((a, b) => (a.id < b.id ? -1 : 1)),
        [
          { cwd: shop, id: uuid(1), title: 'Fix the price' },
          { cwd: other, id: uuid(3), title: 'elsewhere' },
          { cwd: api, id: uuid(4), title: 'In a subfolder' },
          { cwd: gone, id: uuid(5), title: 'In a worktree that is gone' },
        ],
      )
      const before = readFileSync(file, 'utf8')
      const { cwd, items, providerThreadId, title } =
        (yield* Effect.promise(() => Claude.adopt(uuid(1), only(shop)))) ?? assert.fail()
      assert.deepStrictEqual([cwd, title], [shop, 'Fix the price'])
      assert.notStrictEqual(providerThreadId, uuid(1))
      assert.deepStrictEqual(summary(items), [
        'UserMessage completed Fix the price',
        'AgentMessage completed Looking.',
        'Command completed README.md',
        'Command declined',
        'UserMessage completed /review 12',
        'Proposal completed Do it',
        'UserMessage completed look\n\n[image]',
        'AgentMessage completed Slow.',
        'Command running',
      ])
      assert.strictEqual(items[0]?.at, 1e12)
      assert.strictEqual(readFileSync(file, 'utf8'), before)
      // The copy is the app's.
      assert.include(readdirSync(join(file, '..')), `${providerThreadId}.jsonl`)
      assert.lengthOf(yield* list, 4)

      // The window can't have one of another folder.
      assert.isNull(yield* Effect.promise(() => Claude.adopt(uuid(3), only(shop))))

      // Its copy is still kept under the folder that is gone.
      const inShop = (yield* Effect.promise(() => Claude.adopt(uuid(5), only(shop)))) ?? assert.fail()
      assert.strictEqual(inShop.cwd, shop)
      const message = inShop.items.find(({ content }) => 'text' in content && content.text === 'And?')?.id
      const cut = { providerThreadId: inShop.providerThreadId, message: message ?? assert.fail(), reply: null }
      const upTo = (yield* Effect.promise(() => Claude.copyUpTo(cut))) ?? assert.fail()
      const { items: earlier } =
        (yield* Effect.promise(() => Claude.adopt(ConversationId.make(upTo), only(shop)))) ?? assert.fail()
      assert.deepStrictEqual(summary(earlier), [
        'UserMessage completed In a worktree that is gone',
        'AgentMessage completed Yes.',
      ])
    }),
  )

  it.live('deletes only the conversation that it is told to', () =>
    Effect.gen(function* () {
      const home = yield* folder
      const [copy, whole] = [1, 2].map((number) => write(home, '/shop', number, [user('hello')]))
      const env = { PATH: process.env.PATH ?? '', HOME: home, CLAUDE_CONFIG_DIR: home }
      yield* forget(uuid(1), env)
      assert.deepStrictEqual(
        [copy, whole].map((file) => existsSync(file ?? '')),
        [false, true],
      )
    }),
  )

  it.live('keeps a conversation that was quiet for long, unless the user says for how long', () =>
    Effect.gen(function* () {
      const home = yield* folder
      const shop = join(home, 'shop')
      mkdirSync(join(shop, '.claude'), { recursive: true })
      const env = { PATH: process.env.PATH ?? '', HOME: home, CLAUDE_CONFIG_DIR: home }
      const now = Date.now()
      const DAY = 86_400_000
      const daysOld = (file: string) => Math.abs(Math.round((now - statSync(file).mtimeMs) / DAY))
      const files = [25, 5, 25].map((days, at) => {
        const file = write(home, shop, at + 1, [user('hello'), claude(text('hi'))])
        utimesSync(file, (now - days * DAY) / 1000, (now - days * DAY) / 1000)
        return file
      })
      const ids = [uuid(1), uuid(2), uuid(9)]
      for (const settings of [join(home, 'settings.json'), join(shop, '.claude', 'settings.json')]) {
        writeFileSync(settings, '{ "cleanupPeriodDays": 30 }')
        yield* keep(ids, now - 20 * DAY, env)
        assert.deepStrictEqual(files.map(daysOld), [25, 5, 25])
        rmSync(settings)
      }
      yield* keep(ids, now - 20 * DAY, env)
      // The last one is of no chat.
      assert.deepStrictEqual(files.map(daysOld), [0, 5, 25])
      yield* homeIs(home)
      const items = Claude.itemsOf(yield* Effect.promise(() => getSessionMessages(uuid(1))))
      assert.deepStrictEqual(summary(items), ['UserMessage completed hello', 'AgentMessage completed hi'])
    }),
  )

  it.live('copies a conversation up to a message', () =>
    Effect.gen(function* () {
      const dir = yield* folder
      const said = [user('one'), claude(text('first')), user('two'), claude(text('second')), user('three')]
      const summary = [
        { type: 'system', subtype: 'compact_boundary', parentUuid: null, content: '', compactMetadata: {} },
        user('A summary', { isCompactSummary: true }),
      ]
      write(dir, dir, 1, said)
      write(dir, dir, 2, [...said, claude(text('third')), ...summary, claude(text('last')), user('four')])
      yield* homeIs(dir)
      const copy = (number: number, at: number) =>
        Effect.promise(async () => {
          const message = ItemId.make(uuid(number * 1000 + at))
          const copy = await Claude.copyUpTo({ providerThreadId: uuid(number), message, reply: null })
          if (copy === null) return null
          const kept = readFileSync(join(dir, 'projects', dir.replace(/[^a-zA-Z0-9]/g, '-'), `${copy}.jsonl`), 'utf8')
          assert.include(kept, '"hearthside"')
          return ['one', 'first', 'two', 'second', 'three', 'third', 'A summary', 'last', 'four'].filter((text) =>
            kept.includes(`"${text}"`),
          )
        })
      assert.deepStrictEqual(yield* copy(1, 2), ['one', 'first'])
      assert.deepStrictEqual(yield* copy(1, 4), ['one', 'first', 'two', 'second'])
      assert.isNull(yield* copy(1, 0))
      assert(Exit.isFailure(yield* Effect.exit(copy(1, 9))))
      assert.deepStrictEqual((yield* copy(2, 9))?.slice(-2), ['A summary', 'last'])
      const count = () => readdirSync(join(dir, 'projects', dir.replace(/[^a-zA-Z0-9]/g, '-'))).length
      const had = count()
      assert.deepStrictEqual(yield* copy(2, 2), ['one', 'first'])
      assert.strictEqual(count(), had + 1)
    }),
  )

  it.live(
    'asks in a thread of its own, with the folder of the account',
    () =>
      Effect.gen(function* () {
        const dir = yield* folder
        write(join(dir, 'work'), dir, 1, [user('At work')])
        const env = { PATH: process.env.PATH ?? '', HOME: dir, CLAUDE_CONFIG_DIR: join(dir, 'work') }
        const [found] = yield* askForConversations(env)
        assert.strictEqual(found?.title, 'At work')
      }),
    // Here it loads everything from its sources.
    60_000,
  )

  const sought = (number: number, at: number, names = 'A title\nshop') => ({ id: uuid(number), at, names })
  const last = <A, E>(stream: Stream.Stream<A, E>) => Effect.map(Stream.runCollect(stream), (all) => all.at(-1))

  it.live(
    'finds what was said, also beside files that nobody can read',
    () =>
      Effect.gen(function* () {
        const dir = yield* folder
        write(dir, dir, 1, [
          user('Fix the flaky upload'),
          claude(text('So the retry limit is 5 now.'), bash('t1', 'grep zebra')),
          result('t1', 'zebra'),
          user('Thanks'),
          claude(text('Done.')),
        ])
        writeFileSync(write(dir, dir, 2, [user('retry')]), 'retry, but no JSON\n{"type":\n\0\0')
        // Somebody is just writing it.
        const half = write(dir, dir, 3, [user('A retry too'), claude(text('Yes'))])
        writeFileSync(half, readFileSync(half, 'utf8').slice(0, -40))
        write(dir, dir, 4, [
          user('retry before'),
          { type: 'system', subtype: 'compact_boundary', parentUuid: null, content: '', compactMetadata: {} },
          user('A summary with retry', { isCompactSummary: true }),
          claude(text('Later')),
        ])
        write(dir, dir, 6, [
          user('A big one'),
          ...Array.from({ length: 300 }, (_, at) => [
            claude(bash(`t${at}`, 'cat')),
            result(`t${at}`, 'x'.repeat(200_000)),
          ]).flat(),
          claude(text('The last retry')),
        ])
        const env = { PATH: process.env.PATH ?? '', HOME: dir, CLAUDE_CONFIG_DIR: dir }
        const search = yield* makeSearch()
        // The fifth is gone since.
        const among = [1, 2, 3, 4, 5, 6].map((number) => sought(number, 1))
        const find = (...words: ReadonlyArray<string>) =>
          Effect.map(last(search(words, among, dir, env)), (it) => it?.found ?? assert.fail())
        assert.deepStrictEqual(yield* find('retry'), [
          { id: uuid(1), text: 'So the retry limit is 5 now.', words: ['retry'] },
          { id: uuid(3), text: 'A retry too', words: ['retry'] },
          { id: uuid(6), text: 'The last retry', words: ['retry'] },
        ])
        assert.deepStrictEqual(yield* find('zebra'), [])
        assert.deepStrictEqual(yield* find(dir), [])
      }),
    120_000,
  )

  it.live('reads again only what changed, and skips what is too much for it', () =>
    Effect.gen(function* () {
      const asked: Array<ReadonlyArray<string>> = []
      const said = (text: string) => [{ text, plain: text }]
      const search = yield* makeSearch((ids, _, tell) =>
        Effect.sync(() => {
          asked.push(ids)
          for (const [nth, id] of ids.entries()) {
            if (id === uuid(2)) return nth
            tell(id, said(`retry ${asked.length}`))
          }
          return ids.length
        }),
      )
      const find = (...among: ReadonlyArray<ReturnType<typeof sought>>) =>
        Effect.map(last(search(['retry'], among, '', {})), (it) => it?.found.map(({ text }) => text))
      const [one, two, three] = [sought(1, 1), sought(2, 1), sought(3, 1)]
      assert.deepStrictEqual(yield* find(one, two, three), ['retry 1', 'retry 2'])
      assert.deepStrictEqual(asked, [[uuid(1), uuid(2), uuid(3)], [uuid(3)]])
      assert.deepStrictEqual(yield* find(one, two, sought(3, 2)), ['retry 1', 'retry 3'])
      assert.deepStrictEqual(asked.slice(2), [[uuid(3)]])
      // Another account has its own.
      yield* last(search(['retry'], [one], 'other', {}))
      assert.lengthOf(asked, 4)
      const broken = yield* makeSearch(() => Effect.succeed(0))
      const many = [1, 2, 3, 4, 5].map((number) => sought(number, 1))
      assert.include((yield* Effect.flip(last(broken(['retry'], many, '', {})))).message, 'could not be read')
    }),
  )

  it.live('says that Claude summarised what came before', () =>
    Effect.gen(function* () {
      const dir = yield* folder
      write(dir, dir, 1, [
        user('before'),
        claude(text('old')),
        { type: 'system', subtype: 'compact_boundary', parentUuid: null, content: '', compactMetadata: {} },
        user('A summary', { isCompactSummary: true }),
        claude(text('new')),
      ])
      yield* homeIs(dir)
      const { items } = (yield* Effect.promise(() => Claude.adopt(uuid(1), only(dir)))) ?? assert.fail()
      assert.deepStrictEqual(summary(items), [
        'Notice completed Claude summarised the conversation before this to free up space.',
        'AgentMessage completed new',
      ])
    }),
  )
})

describe('looking for words', () => {
  const item = (name: string, content: Item['content']): Item => ({
    id: ItemId.make(name),
    status: 'completed',
    content,
  })
  const items = [
    item('a', { _tag: 'UserMessage', text: 'The retry\nlimit is wrong in the café' }),
    item('b', { _tag: 'AgentMessage', text: 'The limit is 5 now' }),
    item('c', { _tag: 'Command', command: 'grep retry', output: 'retry zebra' }),
    item('d', { _tag: 'UserMessage', text: '!echo zebra' }),
    item('e', { _tag: 'AgentMessage', text: 'Nothing more about the limit' }),
  ]
  const look = (...words: ReadonlyArray<string>) => hear(allSaid(items), 'Fix the upload\nshop', words)

  it('takes what has most of them, and the newest of those', () => {
    assert.deepStrictEqual(look('limit'), { text: 'Nothing more about the limit', words: ['limit'] })
    assert.deepStrictEqual(look('LIMIT', 'cafe')?.words, ['LIMIT', 'cafe'])
    // One of quotation marks, over the end of a line.
    assert.deepStrictEqual(look('retry limit')?.words, ['retry limit'])
  })
  it('needs each of them, where the names count', () => {
    assert.isNull(look('limit', 'elephant'))
    assert.deepStrictEqual(look('limit', 'upload')?.words, ['limit'])
    assert.deepStrictEqual(look('shop', 'upload'), { text: '', words: [] })
  })
  it('finds nothing that only a command has', () => assert.isNull(look('zebra')))
  it('opens where all of what was found is, or nowhere', () => {
    assert.strictEqual(placeOfWords(items, ['limit']), 'e')
    assert.strictEqual(placeOfWords(items, ['retry', 'limit']), 'a')
    assert.isNull(placeOfWords(items, ['limit', 'left out']))
    assert.isNull(placeOfWords(items, []))
  })
})

describe('Codex', () => {
  type Json = Record<string, unknown>
  const scripted = (answers: Record<string, (params: Json) => unknown>) =>
    Effect.gen(function* () {
      const incoming = yield* Queue.make<string, ProviderError>()
      const sent: Array<{ method: string; params: Json }> = []
      const server = yield* AppServer.make({
        send: (line) =>
          Effect.suspend(() => {
            const { id, method, params } = JSON.parse(line)
            if (id === undefined) return Effect.void
            sent.push({ method, params })
            const result = answers[method]?.(params) ?? {}
            const answer = result instanceof Error ? { error: { message: result.message } } : { result }
            return Effect.asVoid(Queue.offer(incoming, JSON.stringify({ id, ...answer })))
          }),
        lines: Stream.fromQueue(incoming),
        kill: Effect.void,
      })
      return { server, sent }
    })
  const thread = (number: number, more = {}) => ({
    ...{ id: uuid(number), preview: `Question ${number}`, name: null, cwd: '/shop', updatedAt: 1000 - number },
    ...{ originator: 'codex_cli_rs', parentThreadId: null, ephemeral: false, ...more },
  })
  const EDITOR = '# Context from my IDE setup:\n\n## Open tabs:\n- a.ts\n\n## My request for Codex:\nTidy up\n'

  it.effect('lists page by page what began elsewhere', () =>
    Effect.gen(function* () {
      const first = [
        thread(1, { name: 'Prices' }),
        thread(2, { originator: 'hearthside' }),
        thread(3, { parentThreadId: 'x' }),
        thread(4, { preview: '' }),
        { id: 'new shape' },
      ]
      const { sent, server } = yield* scripted({
        'thread/list': ({ cursor }) =>
          cursor
            ? { data: [thread(5, { preview: EDITOR, cwd: '/shop/api' })], nextCursor: null }
            : { data: first, nextCursor: 'more' },
      })
      assert.deepStrictEqual(yield* Codex.listConversations(server), [
        { id: uuid(1), title: 'Prices', cwd: '/shop', at: 999_000 },
        { id: uuid(5), title: 'Tidy up', cwd: '/shop/api', at: 995_000 },
      ])
      const lists = sent.filter(({ method }) => method === 'thread/list')
      // It would only give those of exactly that folder.
      assert.isFalse(lists.some(({ params }) => 'cwd' in params))
      assert.lengthOf(lists, 2)
    }),
  )

  it.effect('reads the end of one', () =>
    Effect.gen(function* () {
      const said = (id: string, content: ReadonlyArray<Json>) => ({ type: 'userMessage', id, content })
      const turn = (id: string, ...items: ReadonlyArray<Json>) => ({ id, startedAt: 5, status: 'completed', items })
      const newest = turn(
        '2',
        said('a', [
          { type: 'text', text: EDITOR },
          { type: 'localImage', path: '/x.png' },
        ]),
        { type: 'reasoning', id: 'b', summary: [] },
        {
          ...{ type: 'commandExecution', id: 'c', command: "/bin/zsh -lc 'ls'", status: 'failed' },
          aggregatedOutput: 'no',
        },
        { type: 'futureThing', id: 'd' },
        { type: 'agentMessage', id: 'e', text: 'Done.', startedAtMs: 7000 },
      )
      const oldest = turn('1', said('a', [{ type: 'text', text: 'Hello' }]))
      const { sent, server } = yield* scripted({
        'thread/read': ({ threadId }) =>
          threadId === uuid(9)
            ? new Error('thread not loaded')
            : { thread: thread(1, { cwd: '/shop/.claude/worktrees/gone' }) },
        'thread/turns/list': ({ cursor }) =>
          cursor ? { data: [oldest], nextCursor: null } : { data: [newest], nextCursor: 'more' },
      })
      const { cwd, items, title } = yield* Codex.readConversation(server, uuid(1), only('/shop'))
      assert.deepStrictEqual([cwd, title], ['/shop', 'Question 1'])
      assert.deepStrictEqual(summary(items), [
        'UserMessage completed Hello',
        'UserMessage completed Tidy up\n\n[image]',
        'Command failed no',
        'AgentMessage completed Done.',
      ])
      assert.deepStrictEqual(
        items.map(({ at }) => at),
        [5000, 5000, 5000, 7000],
      )
      for (const asked of [
        Codex.readConversation(server, uuid(9), only('/shop')),
        Codex.readConversation(server, uuid(1), only('/x')),
      ])
        assert.include((yield* Effect.flip(asked)).message, 'no longer has')
      assert.isFalse(sent.some(({ method }) => method === 'thread/fork'))
    }),
  )

  it.effect('finds what was said, and not the folder’s path', () =>
    Effect.gen(function* () {
      const occurrence = (turnId: string, itemId: string, snippet: string) => ({ turnId, itemId, snippet })
      const texts: Record<string, ReadonlyArray<ReturnType<typeof occurrence>>> = {
        [uuid(1)]: [
          occurrence('1', 'a', 'Retry it'),
          occurrence('2', 'a', 'The retry limit is 5'),
          occurrence('3', 'a', 'No limit'),
        ],
        [uuid(2)]: [],
      }
      const said = (id: string, text: string) => ({ type: 'userMessage', id, content: [{ type: 'text', text }] })
      const { sent, server } = yield* scripted({
        'thread/search': () => ({
          data: [1, 2, 3, 4, 9].map((number) => ({ thread: { id: uuid(number) }, snippet: '' })),
          nextCursor: null,
        }),
        'thread/searchOccurrences': ({ searchTerm, threadId }) =>
          texts[String(threadId)]
            ? {
                data: texts[String(threadId)]?.filter(({ snippet }) =>
                  snippet.toLowerCase().includes(String(searchTerm)),
                ),
                nextCursor: null,
              }
            : new Error('thread/searchOccurrences is not supported yet'),
        'thread/turns/list': ({ threadId }) =>
          threadId === uuid(4)
            ? new Error('broken')
            : { data: [{ id: '1', startedAt: 5, items: [said('a', 'An old retry limit')] }], nextCursor: null },
      })
      const among = [1, 2, 3, 4, 5].map((number) => ({ id: uuid(number), at: 1, names: 'A title\nshop' }))
      const find = (...words: ReadonlyArray<string>) => CodexSearch.searchConversations(server, words, among)
      const { cut, found } = yield* find('retry', 'limit')
      assert.isFalse(cut)
      assert.deepStrictEqual(found, [
        { id: uuid(1), text: 'The retry limit is 5', words: ['retry', 'limit'] },
        { id: uuid(3), text: 'An old retry limit', words: ['retry', 'limit'] },
      ])
      // One of those is the newest.
      assert.deepStrictEqual((yield* find('limit')).found[0]?.text, 'No limit')
      assert.deepStrictEqual((yield* find('shop', 'title')).found.length, 5)
      // Each word by itself.
      const asked = sent.flatMap(({ method, params }) => (method === 'thread/search' ? [params.searchTerm] : []))
      assert.deepStrictEqual(asked.slice(0, 2), ['retry', 'limit'])
    }),
  )
})

const [CLAUDE, CODEX] = [AccountId.make('claude'), AccountId.make('codex')]
it.live(
  'makes a chat of a conversation, where it was, once',
  () =>
    Effect.gen(function* () {
      const dir = yield* folder
      const [shop, tree] = [join(dir, 'shop'), join(dir, 'shop-prices')]
      mkdirSync(shop)
      const git = (...args: ReadonlyArray<string>) => execFileSync('git', args, { cwd: shop })
      git('init', '-qb', 'main')
      git('-c', 'user.name=T', '-c', 'user.email=t@e', 'commit', '-qm', 'First', '--allow-empty')
      git('worktree', 'add', '-q', tree)
      const [api, gone, inner] = [join(tree, 'api'), join(shop, '.claude/worktrees/red'), join(shop, 'inner')]
      for (const path of [api, inner]) mkdirSync(path)
      const long = 'Please make the price in the basket the same as the price on the page of the product'
      const kept = [
        { id: uuid(1), title: 'Prices', cwd: tree, at: 3 },
        { id: uuid(2), title: long, cwd: shop, at: 2 },
        { id: uuid(3), title: 'Another project', cwd: dir, at: 1 },
        { id: uuid(6), title: 'One inside this one', cwd: inner, at: 0 },
      ]
      const elsewhere = [
        { id: uuid(4), title: 'In a subfolder', cwd: api, at: 3 },
        { id: uuid(5), title: 'In a worktree that is gone', cwd: gone, at: 2 },
        { id: uuid(7), title: 'Another project', cwd: dir, at: 1 },
      ]
      const file = join(dir, 'conversations.json')
      writeFileSync(file, JSON.stringify({ claude: kept, codex: elsewhere }))
      yield* Effect.acquireRelease(
        Effect.sync(() => (process.env.HEARTHSIDE_CONVERSATIONS = file)),
        () => Effect.sync(() => delete process.env.HEARTHSIDE_CONVERSATIONS),
      )
      const context = yield* Layer.build(
        Threads.layer.pipe(
          Layer.provideMerge(pretending(dir)),
          Layer.provideMerge(Exec.layer),
          Layer.provideMerge(Layer.succeed(LoginEnv, Effect.succeed({ ...process.env, HOME: dir } as Env))),
          Layer.provideMerge(Store.layer(join(dir, 'data.db'))),
          Layer.fresh,
        ),
      )
      yield* Effect.gen(function* () {
        const threads = yield* Threads
        const { BringIn: bringIn, ListConversations, SearchElsewhere } = yield* bringInHandlers
        const BringIn = (of: Omit<Parameters<typeof bringIn>[0], 'at' | 'words'>, at = 3) =>
          Effect.map(bringIn({ ...of, at, words: [] }), ({ thread }) => thread)
        const { id: innerId } = yield* threads.addProject(inner)
        const old = join(shop, 'old')
        mkdirSync(old)
        yield* threads.addProject(old)
        // Its project stays in the sidebar.
        rmSync(old, { recursive: true })
        const { id: projectId } = yield* threads.addProject(shop)
        const of = { projectId, accountId: CLAUDE }
        const list = Effect.map(ListConversations(of), (all) => all.map(({ id }) => id))
        const saying = (id: ThreadId, text: string) =>
          threads.watch(id).pipe(
            Stream.takeUntil((event) => JSON.stringify(event).includes(text)),
            Stream.runDrain,
            Effect.timeout('30 seconds'),
          )
        assert.deepStrictEqual(yield* list, [uuid(1), uuid(2)])
        // Git lists the repo's main folder there too, but that is the other project's.
        const inInner = yield* ListConversations({ projectId: innerId, accountId: CLAUDE })
        assert.deepStrictEqual(
          inInner.map(({ id }) => id),
          [uuid(1), uuid(6)],
        )

        const search = (query: string) =>
          Stream.runCollect(SearchElsewhere({ query })).pipe(
            Effect.map((all) => all.at(-1) ?? assert.fail()),
            Effect.map(({ hits, ...rest }) => ({
              ...rest,
              ids: hits.map(({ conversation }) => conversation.id),
              hits,
            })),
          )
        const said = yield* search('terminal')
        // Those of every project and account, the newest first, and once.
        assert.sameMembers(said.ids.slice(0, 2), [uuid(1), uuid(4)])
        assert.sameMembers(said.ids.slice(2), [uuid(2), uuid(5), uuid(6)])
        assert.deepInclude(said, { cut: false, reading: false, failed: [] })
        const { hits: byName } = yield* search('one inside')
        assert.deepStrictEqual(byName, [
          {
            ...{ projectId: innerId, accountId: CLAUDE, snippet: 'One inside this one', words: ['one', 'inside'] },
            conversation: {
              id: uuid(6),
              title: 'One inside this one',
              cwd: inner,
              at: 0,
              removed: false,
              wentOn: false,
            },
          },
        ])
        assert.deepStrictEqual((yield* search('terminal elephant')).ids, [])
        assert.deepStrictEqual((yield* search('')).ids, [])

        const { itemId, thread: chat } = yield* bringIn({ ...of, id: uuid(1), at: 3, words: ['terminal'] })
        assert.strictEqual(itemId, 'answered 0')
        assert.notInclude((yield* search('terminal')).ids, uuid(1))
        assert.deepInclude(chat, {
          ...{
            projectId,
            account: CLAUDE,
            providerThreadOf: CLAUDE,
            title: 'Prices',
            permission: 'ask',
            context: null,
          },
          worktree: { path: tree, base: 'main' },
        })
        assert.deepStrictEqual(yield* list, [uuid(2)])
        assert.include((yield* Effect.flip(BringIn({ ...of, id: uuid(1) }))).message, 'already')
        assert.include((yield* Effect.flip(BringIn({ ...of, id: uuid(3) }))).message, 'gone')
        yield* saying(chat.id, 'Answered in a terminal.')
        // The agent has it all, so nobody has to tell it.
        yield* threads.sendTurn(chat.id, 'go on')
        yield* saying(chat.id, 'Resumed echo: go on')

        const other = yield* BringIn({ ...of, id: uuid(2) })
        assert.isNull(other.worktree)
        assert.strictEqual(other.title, 'make the price in the basket the same as')
        yield* threads.deleteThread(chat.id)
        assert.deepStrictEqual(yield* list, [uuid(1)])

        // One that got another message elsewhere comes back, as a chat of its own.
        const later = Date.now() + 60_000
        const goesOn = kept.map((one) => (one.id === uuid(2) ? { ...one, at: later } : one))
        writeFileSync(file, JSON.stringify({ claude: goesOn, codex: elsewhere }))
        assert.deepStrictEqual(
          (yield* ListConversations(of)).map(({ id, wentOn }) => [id, wentOn]),
          [
            [uuid(1), false],
            [uuid(2), true],
          ],
        )
        yield* threads.sendTurn(other.id, 'said here')
        yield* saying(other.id, 'Resumed echo: said here')
        const second = yield* BringIn({ ...of, id: uuid(2) }, later)
        assert.notStrictEqual(second.id, other.id)
        yield* saying(other.id, 'said here')
        // A chat of an earlier version doesn't say when it was copied, so nobody knows whether it went on.
        const sql = yield* SqlClient.SqlClient
        yield* sql`UPDATE brought_in SET at = NULL`
        assert.deepStrictEqual(yield* list, [uuid(1)])

        const codex = { projectId, accountId: CODEX }
        assert.deepStrictEqual(
          (yield* ListConversations(codex)).map(({ id, removed }) => [id, removed]),
          [
            [uuid(4), false],
            [uuid(5), true],
          ],
        )
        assert.deepStrictEqual((yield* BringIn({ ...codex, id: uuid(4) })).worktree, { path: tree, base: 'main' })
        const homeless = yield* BringIn({ ...codex, id: uuid(5) })
        assert.isNull(homeless.worktree)
        yield* threads.sendTurn(homeless.id, 'write here.txt')
        yield* saying(homeless.id, 'Wrote it.')
        assert.isTrue(existsSync(join(shop, 'here.txt')))
        yield* threads.sendTurn(homeless.id, 'go on')
        yield* saying(homeless.id, 'Resumed echo: go on')
        const snapshot = yield* Stream.runHead(threads.watch(homeless.id))
        const message = /"id":"([^"]+)"[^{}]*"content":\{"_tag":"UserMessage","text":"go on"/.exec(
          JSON.stringify(snapshot),
        )
        const fork = yield* threads.forkThread(homeless.id, ItemId.make(message?.[1] ?? assert.fail()))
        yield* threads.sendTurn(fork.id, 'and now')
        // Its copy knows all but how the files are now.
        yield* saying(fork.id, 'Resumed echo: <files>')
      }).pipe(Effect.provideContext(context))
    }).pipe(Effect.scoped),
  60_000,
)
