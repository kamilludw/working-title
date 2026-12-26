import {
  changeLine,
  errandLine,
  type FileChange,
  type Item,
  type ItemStatus,
  type PathChange,
  type PlanStep,
} from './domain.ts'
import { printed } from './printed.ts'

/** Of a command or a tool, when the rest is left out. */
const LONGEST = 160
const OUTCOMES: Readonly<Record<ItemStatus, string>> = {
  running: ' (running)',
  completed: '',
  failed: ' (failed)',
  declined: ' (declined)',
  interrupted: ' (stopped)',
}
const KINDS: Readonly<Record<PathChange['kind'], string>> = { add: ' (new)', delete: ' (deleted)', update: '' }
const STEPS: Readonly<Record<PlanStep['status'], string>> = { pending: '[ ]', running: '[ ]', completed: '[x]' }

/** More backticks than there are in a row in the text, so that nothing in it can end the code. */
const ticksAround = (text: string, least: number) =>
  '`'.repeat(Math.max(least, ...[...text.matchAll(/`+/g)].map(([run]) => run.length + 1)))
const block = (text: string, language = 'text') => {
  const ticks = ticksAround(text, 3)
  return `${ticks}${language}\n${text.replace(/\n$/, '')}\n${ticks}`
}
const code = (text: string) => {
  const line = text.replace(/\s+/g, ' ').trim()
  const short = line.length > LONGEST ? `${line.slice(0, LONGEST).toWellFormed()}…` : line
  const ticks = ticksAround(short, 1)
  return short.includes('`') ? `${ticks} ${short} ${ticks}` : `${ticks}${short}${ticks}`
}
const quote = (text: string) => text.trim().replace(/^/gm, '> ')
export const count = (number: number, one: string) => `${number} ${one}${number === 1 ? '' : 's'}`

/** What something is in the text: said by the user or the agent, or a line in a list of what the agent did. */
type Part = { readonly by: 'You' | 'Agent'; readonly text: string } | { readonly did: string; readonly more: string }

const partOf = ({ content, status }: Item, isFull: boolean, shorten: (text: string) => string): Part => {
  const outcome = OUTCOMES[status]
  const agent = (text: string): Part => ({ by: 'Agent', text })
  const did = (line: string, ...more: ReadonlyArray<string>): Part => ({
    did: line,
    more: isFull ? more.filter((text) => text !== '').join('\n\n') : '',
  })
  const output = (text: string) => {
    const shown = printed(text)
    return shown.trim() === '' ? '' : block(shown)
  }
  switch (content._tag) {
    case 'UserMessage': {
      if (content.by !== undefined) return did(errandLine(content.by, status), block(content.text))
      const images = content.images?.length ? `*${count(content.images.length, 'image')}*` : ''
      return { by: 'You', text: [content.text.trim(), images].filter(Boolean).join('\n\n') }
    }
    case 'AgentMessage':
      return agent(content.text.trim())
    case 'Proposal':
      return agent(content.text.trim() && `**Plan**\n\n${content.text.trim()}`)
    case 'Reasoning':
      return agent(isFull && content.text.trim() !== '' ? quote(content.text) : '')
    case 'Plan':
      return agent(content.steps.map(({ status, text }) => `- ${STEPS[status]} ${text}`).join('\n'))
    case 'Answers':
      // As the transcript has them: a secret one is only dots there.
      return agent(
        content.answers
          .map(({ answer, question }) => `**${question}**\n\n${quote(answer ?? '*Skipped*')}`)
          .join('\n\n'),
      )
    case 'Notice':
      return agent(content.text.trim() && quote(content.text))
    case 'Command':
      return did(
        `Ran ${code(shorten(content.command))}${outcome}`,
        /\n/.test(content.command.trim()) || content.command.length > LONGEST ? block(content.command, 'sh') : '',
        output(content.output),
      )
    case 'Check':
      return did(`Checked with ${code(shorten(content.command))}${outcome || ' (passed)'}`, output(content.output))
    case 'Tool':
      return did(`Used ${code(shorten(content.name))}${outcome}`, output(content.input), output(content.output))
    case 'FileChange': {
      const name = ({ kind, path }: PathChange) => `${code(shorten(path))}${KINDS[kind]}`
      const diff = (change: typeof FileChange.Type) =>
        change.diff === '' ? '' : `${name(change)}\n\n${block(change.diff, 'diff')}`
      return did(`${changeLine(status, content.changes, name)}${outcome}`, ...content.changes.map(diff))
    }
    case 'Subagent':
      return did(
        `Subagent ${code(content.name)}${outcome}`,
        content.prompt && quote(content.prompt),
        output(content.steps.join('\n')),
        content.result.trim(),
      )
    case 'FilesRestored':
      return {
        by: 'You',
        text: `*Put ${count(content.changes.length, 'file')} ${content.to === null ? 'back again' : `back as before “${content.to}”`}*`,
      }
  }
}

/** A chat for people to read. What the agent did is one line each, unless `full`. `shorten` is for paths. */
export const toMarkdown = (
  { items, title }: { readonly title: string; readonly items: ReadonlyArray<Item> },
  { full, shorten = (text) => text }: { readonly full: boolean; readonly shorten?: (text: string) => string },
) => {
  let speaker: 'You' | 'Agent' | null = null
  let isInList = false
  let markdown = `# ${title.replace(/\s+/g, ' ').trim()}`
  for (const item of items) {
    const part = partOf(item, full, shorten)
    if ('by' in part && part.text === '') continue
    const by = 'by' in part ? part.by : 'Agent'
    if (by !== speaker) {
      markdown += `\n\n## ${by}`
      isInList = false
    }
    speaker = by
    if ('by' in part) markdown += `\n\n${part.text}`
    else {
      // What belongs to a line of the list is as far in as its text.
      const more = part.more === '' ? '' : `\n\n${part.more.replace(/^(?=.)/gm, '  ')}`
      markdown += `${isInList ? '\n' : '\n\n'}- ${part.did}${more}`
    }
    isInList = 'did' in part && part.more === ''
  }
  return `${markdown}\n`
}

/** A name for its file, whatever is in the title. */
export const fileNameFor = (title: string) => {
  const name = title
    .replace(/[\p{Cc}/\\:*?"<>|]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[. ]+/, '')
    .slice(0, 80)
    .toWellFormed()
    .trim()
  return `${name || 'Chat'}.md`
}
