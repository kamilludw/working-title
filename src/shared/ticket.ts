import { fill, namesIn } from './placeholders.ts'

/** Not the names of standards and models, such as UTF-8. */
const KEY = /(?<![A-Za-z0-9])(?!(?:AES|CVE|GPT|HTTP|ISO|PEP|RFC|SHA|TLS|UTF)-)[A-Z][A-Z0-9]+-\d+(?![A-Za-z0-9])/

/** The key of the ticket that a branch is for, as in `feature.ADPLAT-1234.fix-x`. */
export const ticketIn = (branch: string) => KEY.exec(branch)?.[0] ?? null

/** Whether a branch is for the ticket `key`. Patterns can have it in small letters. */
export const hasTicket = (branch: string, key: string) =>
  branch.toUpperCase().match(new RegExp(KEY, 'g'))?.includes(key.toUpperCase()) ?? false

/** A text in pieces: every second one is a ticket's key. */
export const splitAtTickets = (text: string) => text.split(new RegExp(`(${KEY.source})`))

const PLACEHOLDER = '{{TICKET}}'

/** The address of a ticket. Null when that isn't one on the web, over https. */
export const ticketUrl = (address: string, key: string) => {
  // The placeholder is behind the host, so that no key decides whose page opens.
  if (!/^https:\/\/[^\s/?#@\\{]+\/\S*$/.test(address) || !address.includes(PLACEHOLDER)) return null
  return URL.parse(address.replaceAll(PLACEHOLDER, key))?.href ?? null
}

/** Where the tickets of a project are, from what the user typed: such an address, or that of one ticket. Null for neither. */
export const ticketAddressFrom = (typed: string) => {
  const text = typed.trim().replaceAll('{{ticket}}', PLACEHOLDER)
  if (text.includes(PLACEHOLDER)) return ticketUrl(text, 'A-1') === null ? null : text
  const key = ticketIn(text)
  const host = URL.parse(text)?.host
  if (key === null || host === undefined) return null
  // Jira's boards and lists have addresses of their own for a ticket. What follows a key is mostly its title.
  const address = host.endsWith('.atlassian.net')
    ? `https://${host}/browse/${PLACEHOLDER}`
    : text.slice(0, text.indexOf(key)) + PLACEHOLDER
  return text.startsWith('https://') && ticketUrl(address, key) !== null ? address : null
}

/** Something to work on, as the user named it: by its key, its address, or in a few words. */
export interface Ticket {
  /** What the user wrote. */
  readonly ref: string
  /** `ADPLAT-1234`, or the number of a GitHub issue. */
  readonly key: string | null
  /** What it is about, as far as `ref` tells. */
  readonly words: string
  /** The address of a GitHub issue, which `gh` can read. */
  readonly issue: string | null
}

const fromAddress = (ref: string, address: string, rest: string): Ticket => {
  const [issue, number] = /^https:\/\/[\w.-]+\/[\w.-]+\/[\w.-]+\/issues\/(\d+)(?![\w/-])/.exec(address) ?? []
  if (issue !== undefined && number !== undefined) return { ref, key: number, words: rest, issue }
  const key = ticketIn(address)
  // Linear has the title after the key.
  const title = key === null ? '' : (/^\/([\w-]+)/.exec(address.slice(address.indexOf(key) + key.length))?.[1] ?? '')
  return { ref, key, words: rest || title.replaceAll('-', ' '), issue: null }
}

export const ticketFrom = (line: string): Ticket => {
  const ref = line.trim()
  const [first = '', ...others] = ref.split(/\s+/)
  const rest = others.join(' ')
  if (/^https?:\/\//.test(first)) return fromAddress(ref, first, rest)
  // Alone, it can't be anything else.
  if (/^[a-z][a-z0-9]+-\d+$/i.test(ref))
    return { ref: ref.toUpperCase(), key: ref.toUpperCase(), words: '', issue: null }
  const key = ticketIn(ref)
  return { ref, key, words: key === null ? ref : ref.replace(key, ''), issue: null }
}

export interface PullRequestAddress {
  /** Without what follows the number. */
  readonly url: string
  /** `owner/name` */
  readonly repo: string
  readonly number: number
}
/** What an address alone leads to. Null for any other text, and for one that names neither. */
export const placeIn = (
  typed: string,
):
  | { readonly _tag: 'PullRequest'; readonly of: PullRequestAddress }
  | { readonly _tag: 'Ticket'; readonly key: string; readonly address: string }
  | null => {
  const address = typed.trim()
  if (!/^https?:\/\/\S+$/.test(address)) return null
  const [, url, repo, number] = /^(https?:\/\/[\w.-]+\/([\w.-]+\/[\w.-]+)\/pull\/(\d+))(?![\w-])/.exec(address) ?? []
  if (url && repo && number) return { _tag: 'PullRequest', of: { url, repo, number: Number(number) } }
  const { key } = ticketFrom(address)
  return key === null ? null : { _tag: 'Ticket', key, address }
}

/** How the branch of a ticket is named. In capitals, `{{TICKET}}` is what the rest of the app knows it by. */
export const BRANCH_PATTERN = '{{TICKET}}-{{slug}}'

const MAX_SLUG = 40
const slugOf = (words: string) => {
  const slug = words
    .normalize('NFKD')
    .replace(/[\p{M}'’]/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-|-$/g, '')
  if (slug.length <= MAX_SLUG) return slug
  // Up to the last whole word.
  return slug
    .slice(0, MAX_SLUG + 1)
    .replace(/-[^-]*$/, '')
    .slice(0, MAX_SLUG)
}

/**
 * `{{TICKET}}`, `{{ticket}}` in small letters, and `{{slug}}`, which is the key when nothing else tells tickets apart.
 * Separators around what is missing go too.
 */
export const branchFor = (pattern: string, { key, words }: Pick<Ticket, 'key' | 'words'>) => {
  const ticket = key?.toLowerCase() ?? ''
  const hasKey = namesIn(pattern).some((name) => name.toLowerCase() === 'ticket')
  return (
    fill(pattern, { TICKET: key ?? '', ticket, slug: slugOf(words) || (hasKey ? '' : ticket) })
      .replace(/([-./_])[-./_]+/g, '$1')
      .replace(/^[-./_]+|[-./_]+$/g, '') || 'work'
  )
}

/**
 * A name for a new branch, from the first of the texts that gives the pattern a ticket or a word. Empty when none
 * does. `taken` are the branches that there are: to the disk of a Mac, capitals make no other name.
 */
export const suggestBranch = (pattern: string, texts: ReadonlyArray<string>, taken: ReadonlyArray<string>) => {
  // What the pattern gives anyway says nothing of the text.
  const blank = branchFor(pattern, { key: null, words: '' })
  const name = texts
    .values()
    .map((text) => branchFor(pattern, ticketFrom(text)))
    .find((it) => it !== blank)
  if (name === undefined) return ''
  const others = new Set(taken.map((branch) => branch.toLowerCase()))
  let free = name
  for (let number = 2; others.has(free.toLowerCase()); number++) free = `${name}-${number}`
  return free
}
