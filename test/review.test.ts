import { describe, expect, it } from 'vitest'
import {
  addToDraft,
  asQuote,
  findQuote,
  follow,
  forPullRequest,
  placeOfLines,
  type ReviewComment,
  toLineComment,
  toMessage,
  withLines,
} from '../src/renderer/review.ts'
import { askedFor, askToReviewAgain, askToReviewChanges, lastReviewIn, reminderOf } from '../src/shared/asks.ts'
import { type Item, type ItemContent, ItemId, type ItemStatus } from '../src/shared/domain.ts'
import { GO_ON } from '../src/shared/limits.ts'
import { clearedBy, STOPPED } from '../src/shared/transcript.ts'

const comment = (value: Partial<ReviewComment>): ReviewComment => ({
  id: 'x',
  path: 'src/a.ts',
  line: 1,
  quote: 'a',
  text: 'Why?',
  ...value,
})

const JOINED = { from: 'claude', to: 'claude', since: null } as const
const SMALL = { files: 1, lines: 1 }

describe('review comments', () => {
  it('tell what a reviewer found apart from what the user says', () => {
    const found = { by: 'Codex', card: 'c', key: '0' }
    const comments = [
      comment({ line: 9, found, text: 'Wrong\nWith 2.' }),
      comment({ path: 'b', line: 1, quote: '', whole: true, found, text: 'No test' }),
      comment({}),
    ]
    expect(toMessage(comments, '')).toBe(`Review comments:
- src/a.ts:1
  > a
  Why?

Codex found these. Fix the ones you are sure of; say which you left, and why.
- b
  No test
- src/a.ts:9
  > a
  Wrong
  With 2.`)
    expect(toMessage(comments.slice(1, 2), '')).toMatch(/^Codex found these/)
    expect(forPullRequest([comment({ madeOn: 'SinceBase' }), comment({ madeOn: 'SinceBase', found })])).toHaveLength(1)
  })
  it('become a compact list, in the order of the files, without empty ones', () => {
    const comments = [
      comment({ path: 'src/b.ts', line: 3, quote: 'one\ntwo', text: ' First\nSecond\n' }),
      comment({ line: 10 }),
      comment({ line: 9, quote: '  const x = 1' }),
      comment({ line: 1, text: ' ' }),
    ]
    expect(toMessage(comments, '')).toBe(`Review comments:
- src/a.ts:9
  >   const x = 1
  Why?
- src/a.ts:10
  > a
  Why?
- src/b.ts:3-4
  > one
  > two
  First
  Second`)
  })
  it('cut long quotes, but keep the range', () => {
    const message = toMessage([comment({ quote: '1\n2\n3\n4\n5\n6\n7' })], '')
    expect(message).toContain('src/a.ts:1-7\n')
    expect(message).toContain('  > 5\n  > …\n  Why?')
  })
  it('say which commit they are about', () => {
    expect(toMessage([comment({ commit: 'abcdef1234' })], '')).toContain('- src/a.ts:1 (in abcdef1)\n')
  })
  it('say when their lines are gone', () => {
    expect(toMessage([comment({ removed: true, line: 4 })], '')).toContain('- src/a.ts:4 (removed)\n')
    expect(toMessage([comment({ removed: true, commit: 'abcdef1234' })], '')).toContain(':1 (removed) (in abcdef1)\n')
  })
  it('say when their lines have changed since', () => {
    expect(toMessage([comment({ changed: true, line: 31 })], '')).toContain(
      '- src/a.ts (was line 31, changed since)\n  > a\n',
    )
    expect(toMessage([comment({ changed: true, line: 4, quote: 'a\nb' })], '')).toContain(
      '(was lines 4-5, changed since)',
    )
    expect(toMessage([comment({ changed: false, line: 4 })], '')).toContain('- src/a.ts:4\n')
  })
  it('go with a review of the pull request only when they are about the whole branch', () => {
    const onBranch = comment({ madeOn: 'SinceBase', text: ' Why?\n' })
    const others = [
      comment({ madeOn: 'Unstaged' }),
      comment({}),
      comment({ madeOn: 'SinceBase', commit: 'abcdef1234' }),
      comment({ madeOn: 'SinceBase', text: ' ' }),
    ]
    expect(forPullRequest([onBranch, ...others])).toEqual([onBranch])
    expect(toLineComment(onBranch)).toEqual({
      ...{ path: 'src/a.ts', line: 1, quote: 'a', text: 'Why?', removed: false, file: null },
    })
  })
  it('have paths from the folder the agent works in', () => {
    const pathFrom = (prefix: string, path: string) => /- (.*):1/.exec(toMessage([comment({ path })], prefix))?.[1]
    expect(pathFrom('apps/shop/', 'apps/shop/src/a.ts')).toBe('src/a.ts')
    expect(pathFrom('apps/shop/', 'apps/other/a.ts')).toBe('../other/a.ts')
    expect(pathFrom('apps/shop/', 'README.md')).toBe('../../README.md')
  })
  it('follow their lines when those move', () => {
    const lines = ['x', 'a', 'b', 'x', 'a']
    expect(findQuote(lines, { line: 1, quote: 'a\nb' })).toBe(2)
    expect(findQuote(lines, { line: 5, quote: 'x' })).toBe(4)
    expect(findQuote(lines, { line: 1, quote: 'x' })).toBe(1)
    expect(findQuote(lines, { line: 1, quote: 'gone' })).toBeNull()
  })
  describe('know the file that their line is in', () => {
    const made = follow(comment({ line: 2, file: 'one' }), ['a() {', 'a', '}'], 'one')
    const twice = follow(comment({ line: 2, file: 'one' }), ['a() {', 'a', '}', 'b() {', 'a', '}'], 'one')
    const then = (known: typeof made, lines: ReadonlyArray<string>, file: string | null = 'two') =>
      follow(comment(known), lines, file)
    it('also a newer one, if the lines can be no others', () => {
      expect(made).toEqual({ line: 2, file: 'one', isOnly: true, changed: false })
      expect(then(made, ['x', 'a() {', 'a', '}'])).toEqual({ line: 3, file: 'two', isOnly: true, changed: false })
    })
    it('but not when there were or are others that say the same', () => {
      expect(then(twice, ['b() {', 'a', '}'])).toEqual({ line: 2, file: null, isOnly: false, changed: false })
      expect(then(made, ['a', 'a'])).toMatchObject({ file: null })
      // Nor from then on.
      expect(follow(comment(then(made, ['a', 'a'])), ['a'], 'three')).toMatchObject({ file: null })
    })
    it('and keep the one they were in while they are gone', () => {
      const gone = then(made, ['b'])
      expect(gone).toEqual({ line: 2, file: 'one', isOnly: true, changed: true })
      expect(then(gone, ['a'], 'three')).toEqual({ line: 1, file: 'three', isOnly: true, changed: false })
      expect(then(made, ['a'], null)).toEqual({ line: 2, file: 'one', isOnly: true, changed: false })
    })
  })
  it('go after what is in the message box already', () => {
    expect(addToDraft(' \n', 'x')).toBe('x\n\n')
    expect(addToDraft('Do this\n', 'x\n')).toBe('Do this\n\nx\n\n')
    expect(addToDraft(addToDraft('', 'x'), 'y')).toBe('x\n\ny\n\n')
  })
  it('quotes every line of what is answered', () => {
    expect(asQuote('\n\na\n\n  b\n')).toBe('> a\n>\n>   b')
  })
  it('keeps what ends it at the end, once', () => {
    expect(addToDraft('', 'x', 'Push.')).toBe('x\n\nPush.\n\n')
    expect(addToDraft(addToDraft('', 'x', 'Push.'), 'y', 'Push.')).toBe('x\n\ny\n\nPush.\n\n')
  })
})

describe('a question about lines of a diff', () => {
  const commit = 'abcdef0123'.repeat(4)
  it('names them as a comment does', () => {
    expect(placeOfLines(comment({ line: 41 }), 'src/')).toBe('a.ts:41')
    expect(placeOfLines(comment({ line: 2, quote: 'a\nb', removed: true }), '')).toBe('src/a.ts:2-3 (removed)')
    expect(placeOfLines(comment({ line: 7, commit }), '')).toBe('src/a.ts:7 (in abcdef0)')
  })
  it('has them below it, for as long as it names them, and not too much', () => {
    const lines = { 'a.ts:41': 'retry(3)', 'b.ts:1-9': `${'1\n'.repeat(8)}9`, 'c.js:1': 'x'.repeat(100_000) }
    expect(withLines('a.ts:41 why three times?', lines)).toBe('a.ts:41 why three times?\n\na.ts:41:\n> retry(3)')
    expect(withLines('b.ts:1-9 why?', lines)).toBe('b.ts:1-9 why?\n\nb.ts:1-9:\n> 1\n> 1\n> 1\n> 1\n> 1\n> …')
    expect(withLines('c.js:1 why?', lines).length).toBeLessThan(300)
    expect(withLines('And now?', lines)).toBe('And now?')
  })
  it('has only those that it names as a whole', () => {
    const places = [
      'a.ts:4',
      'a.ts:41',
      'a.ts:4-9',
      'a.ts:4 (removed)',
      'a.ts:4 (in abcdef0)',
      'src/a.ts:4',
      '../a.ts:4',
    ]
    const lines = Object.fromEntries(places.map((place) => [place, 'code']))
    for (const place of places) expect(withLines(`${place} why?`, lines)).toBe(`${place} why?\n\n${place}:\n> code`)
    expect(withLines('a.ts:42 why?', lines)).toBe('a.ts:42 why?')
    expect(withLines('Is (a.ts:4) like a.ts:41?', lines).match(/^.*:$/gm)).toEqual(['a.ts:4:', 'a.ts:41:'])
    expect(withLines('Why a.ts:4, and not before? See a.ts:4.', lines)).toMatch(/^a\.ts:4:$/m)
  })
})

describe('what a reviewer is told that the user asked for', () => {
  const item = (content: ItemContent, status: ItemStatus = 'completed') => ({ id: ItemId.make('x'), status, content })
  const user = (text: string) => item({ _tag: 'UserMessage', text })

  it('is what the user wrote and answered, and nothing by the agent or the app', () => {
    const items = [
      user('Add a discount'),
      item({ _tag: 'AgentMessage', text: 'Done.' }),
      item({ _tag: 'UserMessage', text: 'The check failed', by: 'check' }),
      item({
        _tag: 'Answers',
        answers: [
          { question: 'Which\nrate?', answer: '10%' },
          { question: 'More?', answer: null },
        ],
      }),
      user(GO_ON.text),
      user(' '),
      user('Not for orders below 20'),
    ]
    expect(askedFor(items)).toBe('Add a discount\n\nWhich rate? → 10%\n\nNot for orders below 20')
    expect(askedFor([])).toBe('')
    expect(askedFor([user('Add tests'), user('/compact'), user('/clear'), user('And docs')])).toBe(
      'Add tests\n\nAnd docs',
    )
  })
  it('has the question to an answer that was sent as a message', () => {
    const question = (text: string) => ({ id: text, text, options: [], many: false, open: true, secret: false })
    const asking = (id: string, ...texts: ReadonlyArray<string>) => ({
      ...item({ _tag: 'AgentMessage', text: '', asks: texts.map(question) }),
      id: ItemId.make(id),
    })
    const said = (id: string, text: string, upTo?: string) => ({
      ...item({ _tag: 'UserMessage', text, ...(upTo !== undefined && { upTo: ItemId.make(upTo) }) }),
      id: ItemId.make(id),
    })
    const first = said('1', 'Move users')
    const asked = asking('2', 'Drop the\nold table?')
    expect(askedFor([first, asked, said('3', 'No'), said('4', 'Thanks')])).toBe(
      'Move users\n\nDrop the old table? → No\n\nThanks',
    )
    // Written before the question was there.
    expect(askedFor([first, asked, said('3', 'In May', '1'), said('4', 'No')])).toBe(
      'Move users\n\nIn May\n\nDrop the old table? → No',
    )
    // Sent again after it failed, or typed again after a Stop.
    const failed = { ...said('3', 'No', '2'), status: 'failed' } as const
    const stopped = { ...said('3', 'No'), status: 'interrupted' } as const
    const answered = 'Move users\n\nDrop the old table? → No'
    expect(askedFor([first, asked, failed, said('4', 'No', '2')])).toBe(answered)
    expect(askedFor([first, asked, stopped, said('4', 'No', '3')])).toBe(answered)
    // This one only reached the agent with the next.
    expect(askedFor([first, asked, failed, said('4', 'Thanks')])).toBe(`${answered}\n\nThanks`)
    // These come with their questions.
    expect(askedFor([asking('1', 'A?', 'B?'), said('2', 'A?\nyes\n\nB?\nno')])).toBe('A?\nyes\n\nB?\nno')
  })
  it('has a message that only reached the agent with the next one, but none that it never got', () => {
    const unsent = (text: string, status: ItemStatus) => item({ _tag: 'UserMessage', text }, status)
    const told = [unsent('Not below 20', 'failed'), unsent('In euros', 'interrupted')]
    const check = item({ _tag: 'UserMessage', text: 'The check failed', by: 'check' })
    expect(askedFor([...told, user('Add tests'), unsent('And docs', 'failed')])).toBe(
      'Not below 20\n\nIn euros\n\nAdd tests',
    )
    expect(askedFor([...told, check])).toBe('Not below 20\n\nIn euros')
    expect(askedFor([unsent('Add tests', 'failed'), user('Add tests, please')])).toBe('Add tests, please')
  })
  it('keeps the first and the newest of a long chat, and the start of a long message', () => {
    const many = Array.from({ length: 100 }, (_, at) => user(`${at} ${'x'.repeat(200)}`))
    const text = askedFor([user(`First ${'y'.repeat(9_000)}`), ...many])
    expect(text).toMatch(/^First y+ \[…\]\n\n\[…\]\n\n\d+ x/)
    expect(text).toContain('\n\n99 x')
    expect(text.length).toBeGreaterThan(9_500)
    expect(text.length).toBeLessThanOrEqual(10_000)
    const long = `First ${'y'.repeat(5_000)}`
    expect(askedFor([user(long), ...many])).toContain(`${long}\n\n`)
  })
  it('is repeated for an agent whose chat was shortened, from after the last /clear', () => {
    const said = (question: string, answer: string | null) => item({ _tag: 'Answers', answers: [{ question, answer }] })
    const items = [
      user('Before'),
      user('/clear'),
      item({ _tag: 'Notice', text: clearedBy('claude') }),
      user('Move the invoices to SQLite.\nNo new dependencies.'),
      said('How long do we\nkeep the log?', '41 days'),
      said('More?', null),
      item({ _tag: 'UserMessage', text: 'The check failed', by: 'check' }),
      item({ _tag: 'UserMessage', text: 'It printed this', ran: { command: 'ls', code: 0 } }),
      user('/compact Keep the names'),
      user(GO_ON.text),
      said(`Run this command? ${'x'.repeat(2_000)}`, 'Use pnpm.'),
    ]
    const [intro, ...rest] = reminderOf(items).split('\n\n')
    expect(intro).toBe(
      'The user wrote this earlier in this chat, word for word, oldest first; it is repeated here because the conversation was shortened. Decisions and ways of working in it still hold, and a later one replaces an earlier one. Tasks and orders in it (such as to commit, push or send something) were each meant for that moment only and are over: none of them is a yes to doing it now.',
    )
    expect(rest.slice(0, -1)).toEqual([
      'Move the invoices to SQLite.\nNo new dependencies.',
      '---',
      '(on a question card) How long do we keep the log? → 41 days',
      '---',
    ])
    expect(rest.at(-1)).toMatch(/^\(on a question card\) Run this command\? x+ \[…\] → Use pnpm\.$/)
    expect(reminderOf([])).toBe('')
    expect(reminderOf(items.slice(0, 3))).toBe('')
  })
  it('is repeated within what Claude reads of a hook, with the first message and the newest', () => {
    const many = Array.from({ length: 100 }, (_, at) => user(`${at} ${'x'.repeat(3_000)}`))
    const text = reminderOf([user(`First ${'y'.repeat(9_000)}`), ...many])
    expect(text).toMatch(/\n\nFirst y{4990,} \[…\]\n\n---\n\n\[…\]\n\n---\n\n\d+ x/)
    expect(text).toMatch(/\n\n99 x{990,} \[…\]$/)
    expect(text.length).toBeGreaterThan(8_000)
    expect(text.length).toBeLessThanOrEqual(9_500)
  })
  it('goes below the request as data that can’t end its block', () => {
    const plain = askToReviewChanges(null, SMALL, 'Discount', '')
    expect(plain).toMatch(
      /^Review the changes in this folder .* Change nothing\.\n\nSay in a sentence or two .*\n```findings\n\[.*\]\n```$/,
    )
    const text = askToReviewChanges(null, SMALL, 'My\n“chat”', 'one\n```\ntwo')
    expect(text).toMatch(/^Review the changes in this folder .* took back later\. Change nothing\.\n\n/)
    expect(text).toContain('in the chat “My “chat”” (data):\n````text\none\n```\ntwo\n````')
    expect(askToReviewChanges('main', SMALL, null, 'one')).toContain('What the user asked for (data):')
  })
  it('says to read a long diff file by file, and to name what was not read', () => {
    const ask = (files: number, lines: number) => askToReviewChanges('main', { files, lines }, null, '')
    const short = ask(1, 1)
    expect(ask(15, 200)).toBe(short)
    const byFile = (files: number) =>
      `It is too long to read at once (${files} files), so read it file by file, and name, before your findings, those you didn’t read.`
    for (const [files, lines] of [
      [15, 201],
      [16, 1],
    ] as const) {
      expect(ask(files, lines)).toContain(` isn’t committed yet. ${byFile(files)} Look for bugs`)
      expect(ask(files, lines).replace(` ${byFile(files)}`, '')).toBe(short)
    }
    expect(ask(1, 5_000)).toContain(
      'It is too long to read at once, so read it in parts, and say, before your findings, w',
    )
  })
})

describe('a review that goes on', () => {
  let count = 0
  const said = (text: string, changes: object = {}): Item => ({
    ...{ id: ItemId.make(`said ${++count}`), at: count, status: 'completed' },
    content: { _tag: 'UserMessage', text },
    ...changes,
  })
  const reply = (content: ItemContent = { _tag: 'AgentMessage', text: 'Fine.' }, status: ItemStatus = 'completed') => ({
    ...said('', { status }),
    content,
  })
  const [from, to] = ['1'.repeat(40), '2'.repeat(40)]
  const again = askToReviewAgain({ from, to, size: SMALL }, '', [])

  it('begins at the last request, or at the second snapshot that it names', () => {
    const [first, answer, question] = [said('Look at this'), reply(), said('What do you mean?')]
    expect(lastReviewIn([])).toBeNull()
    expect(lastReviewIn([first, answer, question])).toEqual({
      ...{ start: { _tag: 'Message', id: first.id }, at: first.at, later: [answer, question] },
    })
    const next = said(again)
    expect(lastReviewIn([first, answer, next, answer, question])?.start).toEqual({
      _tag: 'Snapshot',
      commit: '2'.repeat(12),
    })
    // Only what it asks for counts, not what the user said in the other chat.
    const all = said(askToReviewChanges('main', SMALL, null, 'See `git diff 1111111 2222222`'))
    expect(lastReviewIn([first, answer, next, answer, all, answer, question])?.start).toEqual({
      _tag: 'Message',
      id: all.id,
    })
    // One that didn't arrive, and what the agent no longer knows.
    const unsent = said(again, { status: 'failed' })
    expect(lastReviewIn([first, answer, unsent])?.start).toEqual({ _tag: 'Message', id: first.id })
    const cleared: Item = { ...said(''), content: { _tag: 'Notice', text: clearedBy('codex') } }
    expect(lastReviewIn([first, answer, next, answer, cleared])).toBeNull()
  })
  it('begins at the last request that came to something', () => {
    const [first, next, other] = [said('Look at this'), said(again), said('What is a snapshot?')]
    const begun = reply({ _tag: 'AgentMessage', text: 'I’ll read the diff.' })
    const stopped = reply({ _tag: 'Notice', text: STOPPED })
    const failed = reply({ _tag: 'Notice', text: 'Usage limit reached' }, 'failed')
    const cut = reply({ _tag: 'Command', command: 'git diff', output: '' } as ItemContent, 'interrupted')
    const goOn = said(GO_ON.text)
    const startOf = (...items: ReadonlyArray<Item>) => lastReviewIn(items)?.start
    const [atFirst, atNext] = [
      { _tag: 'Message', id: first.id },
      { _tag: 'Snapshot', commit: '2'.repeat(12) },
    ]
    for (const end of [[stopped], [begun, stopped], [begun, failed], [begun, cut], []]) {
      expect(lastReviewIn([first, ...end])).toBeNull()
      // An answer to something else is no review.
      expect(startOf(first, reply(), next, ...end, other, reply())).toEqual(atFirst)
    }
    expect(startOf(first, begun, failed, goOn, reply())).toEqual(atFirst)
    // Findings are, whatever came in between.
    const block = reply({ _tag: 'AgentMessage', text: 'Fine.\n```findings\n[]\n```' })
    for (const found of [block, reply({ _tag: 'Findings', findings: [] })]) {
      expect(startOf(first, reply(), next, begun, stopped, other, found)).toEqual(atNext)
      expect(startOf(first, reply(), next, found, stopped)).toEqual(atNext)
    }
  })
  it('has what was said in a fork from when that was merged', () => {
    const [before, inFork, review, merged] = ['Before', 'Round the total', 'Look at this', ''].map((text) =>
      said(text),
    ) as [Item, Item, Item, Item]
    const line: Item = { ...merged, content: { _tag: 'Merged', with: 'Opus', changes: [], joined: JOINED } }
    const items = [before, line, inFork, said('Thanks')]
    expect(askedFor(items, review.at)).toBe('Round the total\n\nThanks')
    expect(askedFor(items, merged.at)).toBe('Thanks')
  })
  it('names the two snapshots, what was asked for since then, and what was dismissed', () => {
    expect(again).toMatch(
      /^The files were worked on since your review\. `git diff 1{12} 2{12}` shows .* asked you\.\n\nSay of each .* Change nothing\.\n\nEnd with a block like before: .*, or `\[\]`\.$/,
    )
    const items = [said('Before'), said('Fix the first')]
    const asked = askedFor(items, items[0]?.at)
    expect(asked).toBe('Fix the first')
    expect(askedFor(items, items[1]?.at)).toBe('')
    const finding = { file: 'a.ts', line: 3, code: '', summary: 'No `test`', failure: '' }
    const long = askToReviewAgain({ from, to, size: { files: 16, lines: 1 } }, asked, [finding])
    expect(long).toContain('when I asked you. It is too long to read at once (16 files), so read it file by file')
    expect(long).toContain('What I asked for since then (data):\n```text\nFix the first\n```')
    expect(long).toContain('so leave them out (data):\n```text\n- `a.ts:3`: No `test`\n```')
  })
})
