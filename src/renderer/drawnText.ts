import { widenFences } from './widenFences.ts'

/** A block of code. Its language isn't shown. */
const BLOCK =
  /^[ \t>*+\-\d.)]*(?<fence>~{3,}|`{3,}(?=[^`\n]*$)).*(?<code>(?:\n.*)*?)(?:\n[ \t>]*\k<fence>[`~]*[ \t]*$|(?![\s\S]))/
/** What `[x]: https://…` says isn't there at all. */
const DEFINITIONS = /(?<![^\n]\n)(?:^ {0,3}\[(?!\^)[^\]\n]+\]:[ \t]*\S+(?:[ \t]+["'(].*)?[ \t]*(?:\n|$))+/
/** Nothing in it is a link. */
const CODE = /(?<!`)(?<ticks>`+)(?!`)(?:.|\n(?![ \t]*\n))*?(?<!`)\k<ticks>(?!`)/
const LINK =
  /!?\[(?<label>(?:\\.|`[^`\n]*`|\[[^[\]\n]*\]|[^[\]\\`])*)\]\([ \t]*(?<address><[^>\n]*>|(?:\\.|[^\\\s()]|\([^\s()]*\))*)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/
const PARTS = new RegExp([BLOCK, DEFINITIONS, CODE, LINK].map(({ source }) => source).join('|'), 'gm')

const withoutAddresses = (text: string): string =>
  text.replace(PARTS, (found, ...more) => {
    const { address, code, label, ticks } = more.at(-1) as Partial<Record<string, string>>
    if (ticks !== undefined) return found
    // One without a text shows where it goes.
    return label === undefined ? (code ?? '') : withoutAddresses(label) || (address ?? '')
  })

/** What is on the page of an agent's Markdown, more or less: parsing a long chat for a search would take seconds. */
export const drawnText = (markdown: string) => withoutAddresses(widenFences(markdown))
