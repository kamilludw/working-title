import { assert, describe, it } from '@effect/vitest'
import { answeredItem } from '../src/backend/questions.ts'
import { goAlong, type Stop, type Trail, visit } from '../src/renderer/trail.ts'
import {
  ApprovalId,
  ImageId,
  type Item,
  type ItemContent,
  ItemId,
  type Question,
  ThreadId,
} from '../src/shared/domain.ts'
import { fileNameFor, toMarkdown } from '../src/shared/markdown.ts'

let made = 0
const item = (content: ItemContent, status: Item['status'] = 'completed'): Item => ({
  id: ItemId.make(`${++made}`),
  status,
  content,
})
const CHAT: ReadonlyArray<Item> = [
  item({
    _tag: 'UserMessage',
    text: 'Fix the price\n',
    images: [ImageId.make('00000000-0000-0000-0000-000000000000.png')],
  }),
  item({ _tag: 'Reasoning', text: 'Where is it?' }),
  item({ _tag: 'AgentMessage', text: 'I look **first**.' }),
  item({ _tag: 'Command', command: 'cat /code/shop/a.ts', output: 'one\n```\ntwo\n' }),
  item({ _tag: 'Tool', name: 'Grep `price`', input: '{}', output: '' }),
  item({
    _tag: 'Workflow',
    name: 'review',
    phases: [
      {
        name: 'Review',
        failed: [{ name: 'auth', why: 'No model' }],
        running: [],
        waiting: [],
        done: ['store'],
        stopped: [],
      },
      { name: null, failed: [], running: [], waiting: [], done: [], stopped: ['menu', 'queue'] },
    ],
  }),
  item({ _tag: 'Command', command: 'make test', says: 'Run the tests', output: '' }, 'failed'),
  item({
    _tag: 'FileChange',
    changes: [
      { path: '/code/shop/a.ts', kind: 'update', diff: '-1\n+2' },
      { path: 'b.ts', kind: 'add', diff: '' },
    ],
  }),
  item({
    _tag: 'Plan',
    steps: [
      { text: 'Read', status: 'completed' },
      { text: 'Test', status: 'pending' },
    ],
  }),
  item({ _tag: 'AgentMessage', text: 'Done.' }),
  item({ _tag: 'AgentMessage', text: '' }, 'running'),
  item({ _tag: 'UserMessage', text: 'Thanks' }),
]
const shorten = (text: string) => text.replaceAll('/code/shop/', '')

describe('a chat as Markdown', () => {
  it('has what was said, and a line for what was done', () => {
    assert.strictEqual(
      toMarkdown({ title: 'Fix the price', items: CHAT }, { full: false, shorten }),
      `# Fix the price

## You

Fix the price

*1 image*

## Agent

I look **first**.

- Ran \`cat a.ts\`
- Used \`\` Grep \`price\` \`\`
- Workflow \`review\`: 1 of 4 done · 1 failed
- Ran \`make test\` (failed)
- Changed \`a.ts\`, \`b.ts\` (new)

- [x] Read
- [ ] Test

Done.

## You

Thanks
`,
    )
  })
  it('can have all output, which can’t end its own block', () => {
    const text = toMarkdown({ title: 'x', items: CHAT }, { full: true, shorten })
    assert.include(text, '> Where is it?')
    assert.include(text, '- Ran `cat a.ts`\n\n  ````text\n  one\n  ```\n  two\n  ````\n\n- Used')
    assert.include(text, '  ```diff\n  -1\n  +2\n  ```')
    const agents =
      '  Review: 1 of 2\n\n  - `auth` (failed): No model\n  - Done: `store`\n\n  - Stopped: `menu`, `queue`'
    assert.include(text, `1 of 4 done · 1 failed\n\n${agents}\n\n- Ran`)
  })
  it('ends a code block that was left open, or the rest of the chat would be in it', () => {
    const after = (text: string) => {
      const items = [item({ _tag: 'AgentMessage', text }, 'interrupted'), item({ _tag: 'UserMessage', text: 'Go on' })]
      const [, reply] = toMarkdown({ title: 'x', items }, { full: false }).split(/## Agent\n\n|\n\n## You/)
      return reply
    }
    assert.strictEqual(after('So:\n\n```ts\nconst a'), 'So:\n\n```ts\nconst a\n```')
    assert.strictEqual(after('~~~~\n```\n~~~'), '~~~~\n```\n~~~\n~~~~')
    assert.strictEqual(after('````md\n```ts\na\n```'), '````md\n```ts\na\n```\n````')
    // As far in as it began: at the edge it would begin another.
    assert.strictEqual(after('1. So:\n   ```ts\n   a'), '1. So:\n   ```ts\n   a\n   ```')
    assert.strictEqual(after('- ```ts\n  a'), '- ```ts\n  a\n  ```')
    for (const whole of [
      '```ts\na\n```',
      '- ```ts\n  a\n  ```',
      '````md\n```ts\na\n```\n````',
      '~~~\n```\n~~~',
      '```a``` is code',
      '```md\n1. So:\n    ```\n    a\n    ```\n    ```\n```',
      '```ts\r\na\r\n``` ',
      '```\n``` not yet\n```\nEnd',
    ])
      assert.strictEqual(after(whole), whole.trim())
  })
  it('has output as the chat shows it, and a diff as it is', () => {
    const items = [
      item({ _tag: 'Command', command: 'make', output: '\u001b[31mred\u001b[0m\n10%\r 50%\r100%\n' }),
      item({ _tag: 'Tool', name: 'x', input: '', output: '\u001b[2J' }),
      item({ _tag: 'FileChange', changes: [{ path: 'a', kind: 'update', diff: '-1\r\n+2\r\n' }] }),
    ]
    const text = toMarkdown({ title: 'x', items }, { full: true })
    assert.include(text, '- Ran `make`\n\n  ```text\n  red\n  100%\n  ```\n\n- Used `x`\n')
    assert.include(text, '  -1\r\n  +2\r\n')
  })
  it('says what went wrong in a command', () => {
    const items = [item({ _tag: 'Command', command: 'make | cat', output: '', wrong: 'tests' }, 'failed')]
    assert.include(toMarkdown({ title: 'x', items }, { full: false }), '- Ran `make | cat` (tests failed)')
  })
  it('says that a file was changed only once it was', () => {
    const change = (status: Item['status']) =>
      item({ _tag: 'FileChange', changes: [{ path: 'a.ts', kind: 'update', diff: '' }] }, status)
    const textOf = (status: Item['status']) => toMarkdown({ title: 'x', items: [change(status)] }, { full: false })
    assert.include(textOf('declined'), '- Change `a.ts` (declined)')
    assert.include(textOf('interrupted'), '- Change `a.ts` (stopped)')
    assert.include(textOf('completed'), '- Changed `a.ts`\n')
  })
  it('says so when what the app sent never reached the agent', () => {
    // Interrupted when the user stopped it before the agent had it.
    for (const status of ['failed', 'interrupted'] as const) {
      const items = [item({ _tag: 'UserMessage', text: 'Look', by: 'followUp' }, status)]
      const text = toMarkdown({ title: 'x', items }, { full: false })
      assert.include(text, 'The agent’s own follow-up did not reach it')
    }
  })
  it('tells what the app sent and checked from what the user said', () => {
    const items = [
      item({ _tag: 'Check', command: 'make test', output: 'broken' }, 'failed'),
      item({ _tag: 'UserMessage', text: 'Fix it', by: 'check' }),
      item({ _tag: 'Check', command: 'make test', output: '' }),
    ]
    const text = toMarkdown({ title: 'x', items }, { full: false })
    assert.notInclude(text, '## You')
    assert.include(text, 'Checked with `make test` (failed)')
    assert.include(text, 'Sent the failed check to the agent')
    assert.include(text, 'Checked with `make test` (passed)')
    assert.include(toMarkdown({ title: 'x', items }, { full: true }), 'Fix it')
  })
  it('has plans and answers, but never a secret one', () => {
    const question = { options: [], many: false, open: true }
    const answers = answeredItem(
      {
        _tag: 'Questions',
        id: ApprovalId.make('q'),
        questions: [
          { ...question, id: 'db', text: 'Which database?', secret: false },
          { ...question, id: 'key', text: 'The key?', secret: true },
          { ...question, id: 'more', text: 'Anything else?', secret: false },
        ],
      },
      { db: ['SQLite'], key: ['hunter2'] },
    )
    const items = [item({ _tag: 'Proposal', text: '1. Do it' }), answers]
    for (const full of [true, false]) {
      const text = toMarkdown({ title: 'x', items }, { full })
      assert.include(text, '**Plan**\n\n1. Do it')
      assert.include(text, '**Which database?**\n\n> SQLite')
      assert.include(text, '**The key?**\n\n> ••••')
      assert.include(text, '> *Skipped*')
      assert.notInclude(text, 'hunter2')
    }
  })
  it('has what was said to all of the questions once, below them', () => {
    const ask = (text: string): Question => ({ id: text, text, options: [], many: false, open: true, secret: false })
    const said = answeredItem(
      { _tag: 'Questions', id: ApprovalId.make('q'), questions: [ask('Which database?'), ask('Which parts?')] },
      { _tag: 'Words', text: 'SQLite, all of them' },
    )
    assert.strictEqual(said.status, 'completed')
    assert.include(
      toMarkdown({ title: 'x', items: [said] }, { full: false }),
      '**Which database? Which parts?**\n\n> SQLite, all of them',
    )
  })
  it('has a file name that stays in its folder', () => {
    assert.strictEqual(fileNameFor('Fix a/b: “why?”'), 'Fix a b “why ”.md')
    assert.strictEqual(fileNameFor('../../.zshrc'), 'zshrc.md')
    assert.strictEqual(fileNameFor(' … '.replace('…', '..')), 'Chat.md')
    assert.isAtMost(fileNameFor('x'.repeat(500)).length, 83)
  })
  it('keeps long commands short', () => {
    const items = [item({ _tag: 'Command', command: `echo ${'x'.repeat(500)}\necho 2`, output: '' })]
    assert.isBelow(toMarkdown({ title: 'x', items }, { full: false }).length, 220)
    assert.include(toMarkdown({ title: 'x', items }, { full: true }), '\n  echo 2\n')
  })
})

describe('going back and forward', () => {
  const [a, b, c] = ['a', 'b', 'c'].map((id) => ThreadId.make(id)) as [ThreadId, ThreadId, ThreadId]
  const start: Trail = { back: [], now: null, forward: [] }
  const go = (trail: Trail | null, direction: 'back' | 'forward', gone: ReadonlyArray<Stop> = []) =>
    trail && goAlong(trail, direction, (stop) => !gone.includes(stop))
  const been = [a, b, b, c].reduce(visit, start)

  it('returns the way the user came', () => {
    const back = go(been, 'back')
    assert.strictEqual(back?.now, b)
    assert.strictEqual(go(go(back, 'back'), 'back')?.now, null)
    assert.isNull(go(go(go(back, 'back'), 'back'), 'back'))
    assert.strictEqual(go(back, 'forward')?.now, c)
    assert.isNull(go(been, 'forward'))
    // Going elsewhere from there ends what was ahead.
    assert.isNull(back && go(visit(back, a), 'forward'))
  })
  it('passes over what is gone', () => {
    assert.strictEqual(go(been, 'back', [b])?.now, a)
    assert.isNull(go(been, 'back', [null, a, b]))
    // Both ways round what is gone lead here.
    assert.strictEqual(go([a, b, a].reduce(visit, start), 'back', [b])?.now, null)
  })
})
