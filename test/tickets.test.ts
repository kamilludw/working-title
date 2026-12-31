import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Layer, Option, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { Store } from '../src/backend/Store.ts'
import { Threads } from '../src/backend/Threads.ts'
import { ticketHandlers } from '../src/backend/tickets.ts'
import { linkTickets } from '../src/renderer/linkTickets.ts'
import { type Choices, chosenSince, NO_CHOICES } from '../src/renderer/ticketChoices.ts'
import { AccountId, ProjectId, UNSET } from '../src/shared/domain.ts'
import { hasTicket, placeIn, splitAtTickets, ticketAddressFrom, ticketUrl } from '../src/shared/ticket.ts'

const ADDRESS = 'https://example.atlassian.net/browse/{{TICKET}}'

it('knows the branches of a ticket by its whole key', () => {
  for (const branch of ['ORCH-42', 'feature.orch-42.retry', 'kim/ORCH-42_retry-2', 'v2-ORCH-42'])
    assert.isTrue(hasTicket(branch, 'ORCH-42'), branch)
  for (const branch of ['ORCH-424', 'TORCH-42', 'orch-4-2', 'main'])
    assert.isFalse(hasTicket(branch, 'ORCH-42'), branch)
})

describe('the address of tickets', () => {
  it('is taken as typed, or from the address of one ticket', () => {
    for (const [typed, address] of [
      [` ${ADDRESS} `, ADDRESS],
      ['https://a.example/{{ticket}}?x=1', 'https://a.example/{{TICKET}}?x=1'],
      ['https://example.atlassian.net/browse/ADPLAT-12?focusedId=3', ADDRESS],
      ['https://example.atlassian.net/jira/software/projects/ADPLAT/boards/1?selectedIssue=ADPLAT-12', ADDRESS],
      ['https://linear.app/acme/issue/ENG-12/fix-the-price', 'https://linear.app/acme/issue/{{TICKET}}'],
    ] as const)
      assert.strictEqual(ticketAddressFrom(typed), address)
  })
  it('is only ever one on the web, over https, whose host is written out', () => {
    for (const typed of [
      '',
      'ADPLAT-12',
      'https://example.com/',
      'http://example.com/{{TICKET}}',
      'http://example.com/ADPLAT-12',
      'https://{{TICKET}}.example.com/',
      'https://{{TICKET}}',
      'https://ADPLAT-1.example.com/x',
      'https://me@example.com/{{TICKET}}',
      'javascript:alert("https://a.example/{{TICKET}}")',
      'https://github.com/acme/shop/issues/12',
    ])
      assert.isNull(ticketAddressFrom(typed), typed)
    assert.isNull(ticketUrl('file:///{{TICKET}}', 'A-1'))
    assert.strictEqual(ticketUrl(ADDRESS, 'ADPLAT-1'), 'https://example.atlassian.net/browse/ADPLAT-1')
  })

  it.live('is kept for each project, and refused by the backend too', () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'tickets-')))),
        (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
      )
      const projectId = ProjectId.make('shop')
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO projects (id, name, path) VALUES ('shop', 'shop', ${dir})`
        const api = yield* ticketHandlers
        const now = Effect.map(Stream.runHead(api.WatchTicketAddresses()), Option.getOrThrow)
        const set = (address: string) => api.SetTicketAddress({ projectId, address })
        yield* set('https://example.atlassian.net/browse/ADPLAT-12')
        assert.deepStrictEqual(yield* now, { shop: ADDRESS })
        assert.include((yield* Effect.flip(set('http://example.com/{{TICKET}}'))).message, 'https')
        assert.deepStrictEqual(yield* now, { shop: ADDRESS })
        yield* set(' ')
        assert.deepStrictEqual(yield* now, {})
      }).pipe(
        Effect.provide(
          Layer.mock(Threads, {
            findProject: () => Effect.succeed({} as never),
            isLookedAt: () => false,
            seesQuestions: () => false,
            isSetUnread: () => false,
            cutOff: [],
            unfinished: [],
          }),
        ),
        Effect.provide(Store.layer(join(dir, 'data.db'))),
      )
    }),
  )
})

describe('an address in ⌘K', () => {
  it('is of a pull request, with whatever follows its number, or of a ticket', () => {
    const url = 'https://github.com/acme/shop/pull/512'
    const pullRequest = { _tag: 'PullRequest', of: { url, repo: 'acme/shop', number: 512 } }
    for (const rest of ['', '/', '/files', '/files#diff-1', '?w=1', '#issuecomment-7', '/commits/abc'])
      assert.deepStrictEqual(placeIn(` ${url}${rest} `), pullRequest as never)
    const ticket = (address: string, key: string) =>
      assert.deepStrictEqual(placeIn(address), { _tag: 'Ticket', key, address })
    ticket('https://acme.atlassian.net/browse/SHOP-1234', 'SHOP-1234')
    ticket('https://github.com/acme/shop/issues/7', '7')
  })
  it('is nothing else', () => {
    for (const text of [
      'SHOP-1234',
      'pull/512',
      '#512',
      'see https://github.com/acme/shop/pull/512',
      'https://github.com/acme/shop/pull/new',
      'https://github.com/acme/shop/pull/5a',
      'https://github.com/acme/shop/pulls',
      'https://example.com/docs',
    ])
      assert.isNull(placeIn(text), text)
  })
})

describe('keys in a text', () => {
  it('are found as words of their own', () => {
    assert.deepStrictEqual(splitAtTickets('ADPLAT-1, UTF-8 and (IT-20)'), [
      '',
      'ADPLAT-1',
      ', UTF-8 and (',
      'IT-20',
      ')',
    ])
  })
  it('become links, but not in code or links', () => {
    const text = (value: string) => ({ type: 'text', value })
    const kept = [
      { type: 'inlineCode', value: 'ADPLAT-1' },
      { type: 'link', url: 'https://a.example', children: [{ type: 'strong', children: [text('ADPLAT-1')] }] },
    ]
    const tree = { type: 'root', children: [{ type: 'paragraph', children: [text('See ADPLAT-1.'), ...kept] }] }
    linkTickets(ADDRESS)(tree)
    const link = { type: 'link', url: 'https://example.atlassian.net/browse/ADPLAT-1', children: [text('ADPLAT-1')] }
    assert.deepStrictEqual(tree.children[0]?.children as unknown, [text('See '), link, text('.'), ...kept])
  })
})

it('new ticket lines keep only what was chosen since the window for them was opened', () => {
  const [shop, till] = [ProjectId.make('shop'), ProjectId.make('till')]
  const agent = {
    account: { id: AccountId.make('claude'), provider: 'claude', kind: 'own', name: 'Claude' },
    settings: UNSET,
  } as const
  const kept: Choices = { projectId: shop, agent, allowed: 'edit', planning: false, apart: new Set(['old']) }
  assert.deepStrictEqual(chosenSince(kept, kept), NO_CHOICES)
  const now: Choices = { ...kept, projectId: till, agent: { ...agent }, allowed: 'full', planning: true }
  assert.deepStrictEqual(chosenSince(kept, now), { ...now, apart: NO_CHOICES.apart })
  // Each by itself.
  assert.deepStrictEqual(chosenSince(kept, { ...kept, planning: true }), { ...NO_CHOICES, planning: true })
  // Plan first as it was, or switched off.
  const planned = { ...kept, planning: true }
  assert.isFalse(chosenSince(planned, planned).planning)
  assert.isFalse(chosenSince(planned, kept).planning)
})
