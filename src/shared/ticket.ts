import { fill, namesIn } from './placeholders.ts'

/** The key of the ticket that a branch is for, as in `feature.ADPLAT-1234.fix-x`. */
export const ticketIn = (branch: string) =>
  // Not the names of standards, such as UTF-8.
  /(?<![A-Za-z0-9])(?!(?:AES|CVE|ISO|RFC|SHA|UTF)-)[A-Z][A-Z0-9]+-\d+(?![A-Za-z0-9])/.exec(branch)?.[0] ?? null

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
