import { assert, describe, it } from '@effect/vitest'
import { holdBack, takeReplies, withoutReplies } from '../src/backend/replies.ts'
import { type ItemContent, ItemId } from '../src/shared/domain.ts'

const LINE = '<replies>Yes, open the PR | No, leave it</replies>'
const ASKS = 'All green.\n\nShall I open the PR?'

/** What the user has seen after each piece, and what is still held back at the end. */
const stream = (pieces: ReadonlyArray<string>) => {
  let [shown, held] = ['', '']
  const seen = pieces.map((piece) => {
    const next = holdBack(shown, held + piece)
    shown += next.shown
    held = next.held
    return shown
  })
  return { seen, held }
}

describe('the replies that an agent offers', () => {
  it('are taken out of the end of its answer', () => {
    const replies = ['Yes, open the PR', 'No, leave it']
    assert.deepStrictEqual(takeReplies(`${ASKS}\n\n${LINE}`), { text: ASKS, replies })
    assert.deepStrictEqual(takeReplies(`${ASKS} ${LINE}\n`), { text: ASKS, replies })
    assert.deepStrictEqual(takeReplies(`${ASKS}\n<replies>\nYes, open the PR |\nNo, leave it\n</replies>`), {
      text: ASKS,
      replies,
    })
    assert.deepStrictEqual(takeReplies(`${ASKS}\n<replies>a | b | a | | c | d</replies>`).replies, ['a', 'b', 'c'])
    assert.deepStrictEqual(takeReplies(`${ASKS}\n<replies>Run \`make\` | Use <Suspense></replies>`).replies, [
      'Run `make`',
      'Use <Suspense>',
    ])
    assert.deepStrictEqual(takeReplies(`${ASKS}\n<replies> </replies>`), { text: ASKS, replies: [] })
    assert.deepStrictEqual(takeReplies(`${ASKS}\n${LINE}\nI wait.`).text, `${ASKS}\n\nI wait.`)
  })

  it('are gone from a conversation that comes from elsewhere', () => {
    const of = (content: ItemContent) => withoutReplies({ id: ItemId.make('a'), status: 'completed', content }).content
    const text = `${ASKS}\n${LINE}`
    assert.deepStrictEqual(of({ _tag: 'AgentMessage', text, replies: ['Yes'] }), { _tag: 'AgentMessage', text: ASKS })
    assert.deepStrictEqual(of({ _tag: 'Proposal', text }), { _tag: 'Proposal', text: ASKS })
    // What the user wrote is theirs.
    assert.deepStrictEqual(of({ _tag: 'UserMessage', text }), { _tag: 'UserMessage', text })
  })

  it('stay in text about them, and other text stays as it is', () => {
    for (const text of [
      `So:\n\n\`\`\`\n${LINE}\n\`\`\``,
      `So:\n\n\`\`\`\n${LINE}`,
      `So:\n~~~xml\n${LINE}\n~~~\nand on.`,
      `It ends with \`${LINE}\``,
      `The <replies> tag, or ${LINE}, is hidden.`,
      'What is `<replies>',
      'a < b\n\n<Suspense>\n  <replies-list>\n',
      'No tag.  ',
    ]) {
      assert.deepStrictEqual(takeReplies(text), { text, replies: [] })
      const { held, seen } = stream([...text])
      assert.strictEqual((seen.at(-1) ?? '') + held, text)
    }
    assert.deepStrictEqual(
      takeReplies(`\`\`\`\n${LINE}\n\`\`\`\n${ASKS}\n${LINE}`).text,
      `\`\`\`\n${LINE}\n\`\`\`\n${ASKS}`,
    )
  })

  it('are never seen while they come, wherever the text is cut', () => {
    for (const whole of [`${ASKS}\n\n${LINE}`, `${ASKS} ${LINE}`, `${ASKS}\n\n${LINE}\n\n`, `Use \`a<b\`.\n${LINE}`]) {
      const start = whole.indexOf('<replies>')
      for (let at = 1; at < whole.length; at++) {
        for (const pieces of [[whole.slice(0, at), whole.slice(at)], [...whole.slice(0, at)]]) {
          for (const seen of stream(pieces).seen) assert.isTrue(whole.slice(0, start).startsWith(seen.trimEnd()), seen)
        }
        // As far as it got, when that is told as the whole of it.
        assert.notInclude(takeReplies(whole.slice(0, at)).text.slice(start), '<')
        assert.isTrue(whole.startsWith(takeReplies(whole.slice(0, at)).text))
      }
    }
  })

  it('hold nothing back for longer than it takes to know', () => {
    const { held, seen } = stream([
      'a <',
      ' b <re',
      'ad> ',
      '`<replies>',
      '` or ',
      LINE,
      ' is',
      '\n<replies>\n\n',
      'more',
    ])
    assert.deepStrictEqual(seen, [
      'a ',
      'a < b ',
      'a < b <read> ',
      'a < b <read> `',
      'a < b <read> `<replies>` or ',
      'a < b <read> `<replies>` or ',
      `a < b <read> \`<replies>\` or ${LINE} is`,
      `a < b <read> \`<replies>\` or ${LINE} is\n<replies>\n\n`,
      `a < b <read> \`<replies>\` or ${LINE} is\n<replies>\n\nmore`,
    ])
    assert.strictEqual(held, '')
    // A tag that never ends is no tag.
    assert.strictEqual(stream(['<replies>', 'x'.repeat(2_000)]).held, '')
  })
})
