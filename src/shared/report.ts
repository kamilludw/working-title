import type { ProjectWork, Span, WorkedOn } from './rpc/report.ts'

const midnight = (day: Date, later: number) => new Date(day.getFullYear(), day.getMonth(), day.getDate() + later)
export const addDays = midnight

/** The one before a day, without weekends. */
export const lastWorkingDay = (day: Date) => {
  const back = { 0: 2, 1: 3 }[day.getDay()] ?? 1
  return midnight(day, -back)
}

/** A day of the user's own calendar, which isn't always 24 hours, or also what came before it since `first`. */
export const spanOf = (day: Date, first = day): Span => ({
  from: midnight(first, 0).getTime(),
  to: midnight(day, 1).getTime(),
})

/** A subject as it was before it was squashed or merged on GitHub. */
export const plainSubject = (subject: string) =>
  subject.replace(/^((fixup|squash|amend)! )+/, '').replace(/ \(#\d+\)$/, '')

export interface TicketWork {
  /** Null for what has none. */
  readonly ticket: string | null
  readonly commits: ProjectWork['commits']
  readonly pullRequests: ReadonlyArray<WorkedOn>
  readonly chats: ProjectWork['chats']
}

/** What was done for each ticket. What has none comes last. */
export const byTicket = (
  work: Pick<ProjectWork, 'commits' | 'chats'>,
  pullRequests: ReadonlyArray<WorkedOn>,
): ReadonlyArray<TicketWork> => {
  const titles = new Set(pullRequests.map(({ title }) => title))
  // GitHub names the one commit of a pull request after it. Once is enough.
  const commits = work.commits.filter(({ subject }) => !titles.has(plainSubject(subject)))
  const tickets = new Set([...commits, ...pullRequests, ...work.chats].map(({ ticket }) => ticket))
  const of = <A extends { readonly ticket: string | null }>(all: ReadonlyArray<A>, wanted: string | null) =>
    all.filter(({ ticket }) => ticket === wanted)
  return [...tickets]
    .sort((a, b) => Number(a === null) - Number(b === null))
    .map((ticket) => ({
      ticket,
      commits: of(commits, ticket),
      pullRequests: of(pullRequests, ticket),
      chats: of(work.chats, ticket),
    }))
}

/** `ADPLAT-1: Add a basket` is `Add a basket`, where the key is written already. */
export const withoutKey = (text: string, key: string | null) =>
  key !== null && text.replace(/^\[/, '').startsWith(key)
    ? text.slice(text.indexOf(key) + key.length).replace(/^[\]:\s–-]+/, '') || text
    : text

/** For a stand-up or a time sheet: a line for each ticket, and one for each thing without. */
export const toStandUp = (
  day: string,
  projects: ReadonlyArray<{
    readonly name: string
    readonly tickets: ReadonlyArray<TicketWork>
    readonly urlOf: (ticket: string) => string | null
  }>,
  /** What the reader has to know about all of it. */
  note?: string,
) => {
  const linesOf = ({ tickets, urlOf }: (typeof projects)[number]) =>
    tickets.flatMap(({ chats, commits, pullRequests, ticket }) => {
      const done = [
        ...commits.map(({ subject }) => withoutKey(plainSubject(subject), ticket)),
        ...pullRequests.map(
          ({ number, title, url, what }) => `${withoutKey(title, ticket)} ([#${number}](${url}) ${what.join(', ')})`,
        ),
      ]
      // What was only talked about says something where nothing else does.
      const all =
        ticket === null || done.length === 0 ? [...done, ...chats.map(({ title }) => withoutKey(title, ticket))] : done
      if (ticket === null) return all.map((one) => `- ${one}`)
      const url = urlOf(ticket)
      return [`- ${url === null ? ticket : `[${ticket}](${url})`}: ${[...new Set(all)].join('; ')}`]
    })
  const parts = projects.map((project) => [`**${project.name}**`, ...linesOf(project)].join('\n'))
  return `${[day, ...parts, ...(note ? [note] : [])].join('\n\n')}\n`
}
