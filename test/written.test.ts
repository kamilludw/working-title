import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { Exec } from '../src/backend/Exec.ts'
import { findWritten, unseen, type Written } from '../src/backend/github/written.ts'
import { type Item, ItemId } from '../src/shared/domain.ts'

const NOW = Date.parse('2026-12-30T12:00:00Z')
const after = (seconds: number) => new Date(NOW + seconds * 1000).toISOString()
const SHOP = 'https://github.com/acme/shop'
const wrote = (url: string, body: string, more: object = {}) => ({
  ...{ url, body, viewerDidAuthor: true, createdAt: after(1), lastEditedAt: null, editor: null },
  ...more,
})
const OLD = { createdAt: after(-900) }
const issue = (number: number, more: object = {}) => ({
  ...{ __typename: 'Issue', title: `Bug ${number}`, ...wrote(`${SHOP}/issues/${number}`, `Text ${number}`) },
  ...more,
})

/** What it finds when GitHub has `resources`, by address, and what gh was asked. */
const find = (output: string, resources: Record<string, unknown>) => {
  const asked: Array<{ readonly args: ReadonlyArray<string>; readonly query: string }> = []
  const exec = Exec.of({
    run: (_, args, { input = '' }) => {
      const { query, variables } = JSON.parse(input)
      asked.push({ args, query })
      const answers = Object.entries(variables).map(([name, url]) => [name, resources[url as string] ?? null])
      const data = { viewer: { login: 'me' }, ...Object.fromEntries(answers) }
      return Effect.succeed({ code: 0, stdout: JSON.stringify({ data }), stderr: '' })
    },
  })
  return findWritten(output, NOW).pipe(
    Effect.provideService(Exec, exec),
    Effect.map((written) => ({ written, asked })),
  )
}

describe('what a command wrote on GitHub', () => {
  it.effect('is each issue that a loop made from files, asked for once', () =>
    Effect.gen(function* () {
      const urls = [1, 2, 3].map((number) => `${SHOP}/issues/${number}`)
      const resources = Object.fromEntries(urls.map((url, at) => [url, issue(at + 1)]))
      const { asked, written } = yield* find(`Creating issue in acme/shop\n${urls.join('\n')}\n`, resources)
      assert.deepStrictEqual(
        written.map(({ sent }) => sent),
        urls.map((url, at) => ({
          ...({ _tag: 'Sent', what: 'issue', on: `shop#${at + 1}` } as const),
          ...{ title: `Bug ${at + 1}`, text: `Text ${at + 1}`, url },
        })),
      )
      assert.lengthOf(asked, 1)
      assert.include(asked[0]?.args.join(' '), '--hostname=github.com')
    }),
  )

  it.effect('is no text that it only read, labelled, or that somebody else edited', () =>
    Effect.gen(function* () {
      const url = `${SHOP}/pull/4`
      const pull = (more: object) => ({ [url]: { ...issue(4), __typename: 'PullRequest', url, ...more } })
      const bot = { lastEditedAt: after(1), editor: { login: 'bot' } }
      for (const more of [OLD, { ...OLD, ...bot }, { viewerDidAuthor: false }])
        assert.deepStrictEqual((yield* find(url, pull(more))).written, [], JSON.stringify(more))
      const mine = pull({ ...OLD, lastEditedAt: after(-4), editor: { login: 'me' } })
      const [edited] = (yield* find(url, mine)).written
      assert.deepInclude(edited, { isNew: false, isEdited: true })
      assert.strictEqual(edited?.sent.what, 'pull request')
      assert.deepStrictEqual((yield* find('no address', {})).asked, [])
      // Another host has another gh.
      assert.deepStrictEqual((yield* find('https://github.acme.com/a/b/issues/1', {})).asked, [])
    }),
  )

  it.effect('is the comment that it names, not the issue it is on', () =>
    Effect.gen(function* () {
      const [page, comment, reply] = [`${SHOP}/pull/4`, '#issuecomment-1', '#discussion_r2'] as const
      const nodes = (...all: ReadonlyArray<unknown>) => ({ nodes: all })
      const pull = {
        ...{ ...issue(4), __typename: 'PullRequest', url: page },
        comments: nodes(null, wrote(`${page}#issuecomment-11`, 'other'), wrote(page + comment, 'One\r\nTwo\u202e')),
        reviewThreads: nodes(null, { comments: nodes(wrote(page + reply, 'Fixed.')) }),
      }
      const { asked, written } = yield* find(`${page + comment} "${page}${reply}"`, { [page]: pull })
      assert.deepStrictEqual(
        written.map(({ sent }) => sent),
        [
          { _tag: 'Sent', what: 'comment', on: 'shop#4', text: 'One\nTwo\\u{202e}', url: page + comment },
          { _tag: 'Sent', what: 'comment', on: 'shop#4', text: 'Fixed.', url: page + reply },
        ],
      )
      assert.lengthOf(asked, 1)
    }),
  )

  it('shows each text once, and an edit of it again', () => {
    const sent = {
      _tag: 'Sent',
      what: 'comment',
      on: 'shop#4',
      text: 'One',
      url: `${SHOP}/pull/4#issuecomment-1`,
    } as const
    const it = (more: Partial<Written> = {}): Written => ({ sent, isNew: true, isEdited: false, ...more })
    const shown = (text: string): Item => ({ id: ItemId.make(text), status: 'completed', content: { ...sent, text } })
    assert.deepStrictEqual(unseen([], it()), sent)
    // Made and corrected by one command.
    assert.deepStrictEqual(unseen([], it({ isEdited: true })), sent)
    assert.isNull(unseen([shown('One')], it({ isEdited: true })))
    assert.deepStrictEqual(unseen([shown('Zero')], it({ isEdited: true })), { ...sent, how: 'edited' })
    assert.deepStrictEqual(unseen([], it({ isNew: false, isEdited: true })), { ...sent, how: 'edited' })
  })
})
