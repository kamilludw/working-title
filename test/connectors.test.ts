import { describe, expect, it } from 'vitest'
import { claudesMessageIn, messageIn, sentBy } from '../src/backend/connectors.ts'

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

describe('what a call gave to other people', () => {
  const address = 'https://acme.atlassian.net/browse/{{TICKET}}'
  const sent = (tool: string, input: unknown, output = '', at: string | null = address) =>
    sentBy(tool, input, output, at)

  it('is a Slack message', () => {
    const input = { channel_id: 'C', message: 'It is\u200b fixed.' }
    expect(sent('slack_send_message', input)).toEqual({ _tag: 'Sent', what: 'message', text: 'It is\\u{200b} fixed.' })
    expect(sent('slack_schedule_message', input)).toMatchObject({ how: 'scheduled' })
    const url = 'https://acme.slack.com/archives/C042/p1735'
    expect(sent('slack_send_message', input, `{"message_link":"${url}"}`)).toMatchObject({ url })
    // One that the text names leads elsewhere.
    expect(sent('slack_send_message', { message: `See ${url}` }, `{"text":"See ${url}"}`)).not.toHaveProperty('url')
    expect(sent('slack_send_message', input, `${url} ${url}6`)).not.toHaveProperty('url')
    expect(sent('slack_send_message_draft', input)).toBeNull()
    expect(sent('slack_send_message', { channel_id: 'C' })).toBeNull()
  })

  it('is a comment on a ticket, or a ticket', () => {
    const on = { on: 'AB-1', url: 'https://acme.atlassian.net/browse/AB-1' }
    const comment = { issueIdOrKey: 'AB-1', commentBody: 'Done.' }
    for (const tool of ['addOrEditJiraIssueComment', 'addCommentToJiraIssue'])
      expect(sent(tool, comment)).toEqual({ _tag: 'Sent', what: 'comment', ...on, text: 'Done.' })
    const edited = { ...comment, issueIdOrKey: 'https://acme.atlassian.net/browse/AB-1', commentId: '7' }
    expect(sent('addOrEditJiraIssueComment', edited)).toMatchObject({ how: 'edited', ...on })
    expect(sent('addCommentToJiraIssue', comment, '', null)).toEqual({
      ...{ _tag: 'Sent', what: 'comment', on: 'AB-1', text: 'Done.' },
    })

    const paragraph = (...texts: ReadonlyArray<string>) => ({
      type: 'paragraph',
      content: texts.map((text) => ({ type: 'text', text })),
    })
    const description = { type: 'doc', content: [paragraph('One ', 'line.'), paragraph('Two.')] }
    const answer = '{"id": "1", "key": "AB-1", "parent": {"key": "AB-0"}}'
    expect(sent('createJiraIssue', { projectKey: 'AB', summary: 'Export', description }, answer)).toEqual({
      ...{ _tag: 'Sent', what: 'ticket', ...on, title: 'Export', text: 'One line.\nTwo.' },
    })
  })

  it('is no label or state of a ticket', () => {
    const edit = (fields: unknown) => sent('editJiraIssue', { issueIdOrKey: 'AB-1', fields })
    expect(edit({ labels: ['bug'] })).toBeNull()
    expect(edit([{ name: 'labels', value: ['bug'] }])).toBeNull()
    const text = { what: 'ticket', how: 'edited', title: 'Export', text: 'x' }
    expect(edit({ summary: 'Export', description: 'x' })).toMatchObject(text)
    const list = [
      { name: 'summary', value: 'Export' },
      { name: 'description', value: 'x' },
    ]
    expect(edit(list)).toMatchObject(text)
    // A field goes by its id, its key or the name that people see.
    expect(
      edit([
        { key: 'summary', value: 'Export' },
        { id: 'description', value: 'x' },
      ]),
    ).toMatchObject(text)
    expect(
      edit([
        { name: 'Summary', value: 'Export' },
        { name: 'Description', value: 'x' },
      ]),
    ).toMatchObject(text)
    expect(edit({ Summary: 'Export', Description: 'x' })).toMatchObject(text)
    expect(sent('transitionJiraIssue', { issueIdOrKey: 'AB-1' })).toBeNull()
  })
})
