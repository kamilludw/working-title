import { describe, expect, it } from 'vitest'
import { claudesMessageIn, messageIn } from '../src/backend/connectors.ts'

describe('a message that a connector sends', () => {
  it('has its text apart from all else that the call says', () => {
    const slack = { channel_id: 'C042', message: 'It is green.\n\nThanks', thread_ts: '17.4', reply_broadcast: true }
    expect(claudesMessageIn('mcp__work__slack_send_message', slack)).toMatchObject({
      title: 'Send this Slack message?',
      text: 'It is green.\n\nThanks',
      about: 'channel_id: C042\nthread_ts: 17.4\nreply_broadcast: true\nconnector: work',
    })
    const scheduled = messageIn('slack_schedule_message', { channel_id: 'C', message: 'Hi', post_at: 1_800_000_000 })
    expect(scheduled).toMatchObject({
      title: 'Schedule this Slack message?',
      about: 'channel_id: C\npost_at: 1800000000',
    })
    const mail = { to: ['a@x.y', 'b@x.y'], bcc: ['c@x.y'], subject: 'Rates', body: 'Hello', cc: [] }
    expect(messageIn('send_message', mail)).toMatchObject({
      text: 'Hello',
      about: 'to: a@x.y, b@x.y\nbcc: c@x.y\nsubject: Rates\ncc: []',
    })
  })

  it('changes nothing but the text', () => {
    const mail = { body: 'Hello', bcc: ['c@x.y'], messageId: 'm', extra: { deep: [1] } }
    expect(messageIn('reply', mail)?.withText('Bye ')).toEqual({ ...mail, body: 'Bye ' })
  })

  it('lets no value pass for another field', () => {
    const about = (input: object) => messageIn('send_message', { body: 'x', ...input })?.about
    expect(about({ to: 'a@x.y\nbcc: none' })).toBe('to: "a@x.y\\nbcc: none"')
    expect(about({ to: ['a@x.y', 'b\nc'] })).toBe('to: ["a@x.y","b\\nc"]')
    expect(about({ 'to\nbcc': 'a' })).toBe('"to\\nbcc": a')
  })

  it('names attached files, and shows all of one that says more', () => {
    const about = (file: object) => messageIn('send_message', { body: 'x', attachments: [file] })?.about
    expect(about({ filename: 'a.pdf', mimeType: 'application/pdf', content: 'JVBE' })).toBe('attachments: a.pdf')
    expect(about({ filename: 'a.pdf', url: 'https://x.y' })).toBe(
      'attachments: [{"filename":"a.pdf","url":"https://x.y"}]',
    )
  })

  it('is none where the text is elsewhere, or the tool another one', () => {
    for (const [tool, input] of [
      ['send_message', { to: 'a', text: 'x' }],
      ['send_message', { to: 'a', body: 'x', htmlBody: '<b>y</b>' }],
      ['send_message', { body: 'x', draftId: 'd' }],
      ['slack_send_message', { channel_id: 'C', message: ' ' }],
      ['slack_send_message', { channel_id: 'C', message: { text: 'x' } }],
      ['slack_send_message', null],
      ['slack_send_message_draft', { channel_id: 'C', message: 'x' }],
      ['constructor', { body: 'x' }],
    ] as const)
      expect(messageIn(tool, input), `${tool} ${JSON.stringify(input)}`).toBeNull()
    expect(claudesMessageIn('slack_send_message', { message: 'x' })).toBeNull()
  })
})
