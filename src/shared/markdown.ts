import { didText, isInStep } from './did.ts'
import {
  changeLine,
  type FileChange,
  type Item,
  type ItemStatus,
  lineInstead,
  type PathChange,
  type PlanStep,
  WRONG,
} from './domain.ts'
import { type ExampleRow, nowText } from './examples.ts'
import { listOf, readable } from './findings.ts'
import { sleptText } from './obstacleText.ts'
import { printed } from './printed.ts'
import { firstWords, labelOf } from './sent.ts'
import { numbered, thrownAwayText } from './transcript.ts'
import { agentsIn, progressOf } from './workflow.ts'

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
/** Ends a code block that the text leaves open, as one that was stopped does, or what comes after would be in it. */
const closed = (text: string) => {
  let open: { readonly ends: RegExp; readonly end: string } | null = null
  for (const line of text.split(/\r\n|\r|\n/)) {
    if (open) {
      if (open.ends.test(line)) open = null
      continue
    }
    const [, before, marks] = /^( {0,3}(?:(?:[-*+]|\d{1,9}[.)]) +)*)(`{3,}(?!.*`)|~{3,})/.exec(line) ?? []
    // As far in as it began: in a list, marks at the edge would begin another block.
    if (before !== undefined && marks !== undefined)
      open = {
        ends: new RegExp(`^ {0,${before.length + 3}}${marks}${marks[0]}*\\s*$`),
        end: `${before.replace(/\S/g, ' ')}${marks}`,
      }
  }
  return open ? `${text}\n${open.end}` : text
}
/** Text in a cell, in which nothing counts as Markdown. */
const cell = (text: string) => text.replace(/[\\`*_~<>[\]|]/g, '\\$&')
const exampleTable = (rows: ReadonlyArray<ExampleRow>) =>
  [
    ['Example', 'Before', 'Now'],
    ['---', '---', '---'],
    ...rows.map((row) => [row.label, row.before, nowText(row)].map(cell)),
  ]
    .map((cells) => `| ${cells.join(' | ')} |`)
    .join('\n')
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
      const line = lineInstead(content, status)
      if (line !== null) return did(line, block(content.text))
      const images = content.images?.length ? `*${count(content.images.length, 'image')}*` : ''
      return { by: 'You', text: [closed(content.text.trim()), images].filter(Boolean).join('\n\n') }
    }
    case 'AgentMessage':
      return agent(closed(readable(content.text).trim()))
    case 'Proposal':
      return agent(content.text.trim() && `**Plan**\n\n${closed(content.text.trim())}`)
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
    case 'Findings':
      return agent(listOf(content.findings))
    case 'LeftOut':
      return agent(`**Not in the reply**\n\n${numbered(content.lines)}`)
    case 'Examples':
      return agent(exampleTable(content.rows))
    case 'Notice':
      return agent(content.text.trim() && quote(content.text))
    case 'Slept':
      return agent(quote(sleptText(content)))
    case 'Command':
      return did(
        `Ran ${code(shorten(content.command))}${content.wrong ? ` (${WRONG[content.wrong]})` : outcome}`,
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
        closed(content.result.trim()),
      )
    case 'Workflow': {
      const names = (what: string, all: ReadonlyArray<string>) =>
        all.length > 0 ? [`- ${what}: ${all.map(code).join(', ')}`] : []
      return did(
        `Workflow ${code(content.name)}: ${progressOf(content, status)}${outcome}`,
        content.error ? quote(content.error) : '',
        ...content.phases.map((phase) =>
          [
            ...(phase.name === null ? [] : [`${phase.name}: ${phase.done.length} of ${agentsIn(phase)}\n`]),
            ...phase.failed.map(({ name, why }) => `- ${code(name)} (failed)${why && `: ${why}`}`),
            ...names(
              'Running',
              phase.running.map(({ name }) => name),
            ),
            ...names('Done', phase.done),
            ...names('Stopped', phase.stopped),
            ...names('Waiting', phase.waiting),
          ].join('\n'),
        ),
      )
    }
    case 'Sent':
      return did(`${labelOf(content)}: ${code(firstWords(content))}`, quote(content.text), content.url ?? '')
    case 'Did':
      return agent(isInStep(content) ? '' : code(shorten(didText(content))))
    case 'ThrownAway':
      return agent(quote(thrownAwayText(content)))
    case 'FilesRestored':
      return {
        by: 'You',
        text: `*Put ${count(content.changes.length, 'file')} ${content.to === null ? 'back again' : `back as before “${content.to}”`}*`,
      }
    case 'Merged':
      return { by: 'You', text: `*Merged from the fork with ${content.with}*` }
  }
}

/** A chat to read. What the agent did is one line each, but for those that are to be `full`. `shorten` is for paths. */
export const toMarkdown = (
  { items, title }: { readonly title: string; readonly items: ReadonlyArray<Item> },
  {
    full,
    shorten = (text) => text,
  }: { readonly full: boolean | ((item: Item) => boolean); readonly shorten?: (text: string) => string },
) => {
  let speaker: 'You' | 'Agent' | null = null
  let isInList = false
  let markdown = `# ${title.replace(/\s+/g, ' ').trim()}`
  for (const item of items) {
    const part = partOf(item, typeof full === 'function' ? full(item) : full, shorten)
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
