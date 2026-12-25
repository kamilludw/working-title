import { widenFences } from './widenFences.ts'

/** A block of code. Its language isn't shown. */
const BLOCK =
  /^[ \t>*+\-\d.)]*(?<fence>~{3,}|`{3,}(?=[^`\n]*$)).*(?<code>(?:\n.*)*?)(?:\n[ \t>]*\k<fence>[`~]*[ \t]*$|(?![\s\S]))/
/** What `[x]: https://…` says isn't there, if a link uses it. */
const DEFINITIONS =
  /(?<definitions>(?<![^\n]\n)(?:^ {0,3}\[(?!\^)[^\]\n]+\]:[ \t]*\S+(?:[ \t]+["'(].*)?[ \t]*(?:\n|$))+)/
/** Nothing in it is a link. */
const CODE = /(?<!`)(?<ticks>`+)(?!`)(?:.|\n(?![ \t]*\n))*?(?<!`)\k<ticks>(?!`)/
const LINK =
  /!?\[(?<label>(?:\\.|`[^`\n]*`|\[[^[\]\n]*\]|[^[\]\\`])*)\]\([ \t]*(?<address><[^>\n]*>|(?:\\.|[^\\\s()]|\([^\s()]*\))*)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/
const PARTS = new RegExp([BLOCK, DEFINITIONS, CODE, LINK].map(({ source }) => source).join('|'), 'gm')

/** Whether a link in the text has the name that the line gives to an address. */
const isUsed = (line: string, text: string) => {
  const name = /\[[^\]]+\](?=:)/.exec(line)?.[0].toLowerCase()
  return name !== undefined && text.toLowerCase().replaceAll(`${name}:`, '').includes(name)
}
const withoutAddresses = (text: string): string =>
  text.replace(PARTS, (found, ...more) => {
    const { address, code, definitions, label, ticks } = more.at(-1) as Partial<Record<string, string>>
    if (ticks !== undefined) return found
    if (definitions !== undefined) return definitions.replace(/^.*$/gm, (line) => (isUsed(line, text) ? '' : line))
    // One without a text shows where it goes.
    return label === undefined ? (code ?? '') : withoutAddresses(label) || (address ?? '')
  })

/** What is on the page of an agent's Markdown, more or less: parsing a long chat for a search would take seconds. */
export const drawnText = (markdown: string) => withoutAddresses(widenFences(markdown))
