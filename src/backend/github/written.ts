import { homedir } from 'node:os'
import { Effect, Option, Schema } from 'effect'
import type { Item } from '../../shared/domain.ts'
import { legible } from '../../shared/legible.ts'
import type { Sent } from '../../shared/sent.ts'
import { graphql } from './gh.ts'

const { NullOr, String: Str, Struct, optionalKey } = Schema

const ADDRESS =
  /https:\/\/github\.com\/([\w.-]+\/([\w.-]+))\/(?:issues|pull)\/(\d+)(?:#(issuecomment-\d+|discussion_r\d+))?/g
const MOST = 50
/** How far this Mac's clock may be from GitHub's, in milliseconds. */
const SLACK = 5_000

/** The issues and pull requests that a command's output names, each with the comments that it names there. */
const pagesIn = (output: string) => {
  const last = [...new Map([...output.matchAll(ADDRESS)].map((found) => [found[0], found])).values()].slice(-MOST)
  const pages = new Map<string, { readonly url: string; readonly on: string; readonly parts: Set<string | null> }>()
  for (const [address, path, name, number, part = null] of last) {
    const on = `${name}#${number}`
    const page = pages.get(`${path}#${number}`) ?? { url: address.replace(/#.*/, ''), on, parts: new Set() }
    page.parts.add(part)
    pages.set(`${path}#${number}`, page)
  }
  return [...pages.values()]
}
type Page = ReturnType<typeof pagesIn>[number]

const WROTE = 'url body viewerDidAuthor createdAt lastEditedAt editor { login }'
const COMMENTS = `comments(last: 20) { nodes { ${WROTE} } }`
const THREADS = `reviewThreads(last: 50) { nodes { comments(last: 5) { nodes { ${WROTE} } } } }`
/** `resource` gives the issue also for the address of a comment on it, so those are asked for beside it. */
const queryFor = (pages: ReadonlyArray<Page>) => {
  const asked = pages.map(({ parts }, at) => {
    const has = (kind: string) => [...parts].some((part) => part?.startsWith(kind))
    const comments = has('issuecomment') ? COMMENTS : ''
    const threads = has('discussion') ? THREADS : ''
    return `p${at}: resource(url: $p${at}) {
      __typename
      ... on Issue { title ${WROTE} ${comments} }
      ... on PullRequest { title ${WROTE} ${comments} ${threads} }
    }`
  })
  return `query(${pages.map((_, at) => `$p${at}: URI!`).join(', ')}) { viewer { login } ${asked.join('\n')} }`
}

const Wrote = {
  url: Str,
  body: Str,
  viewerDidAuthor: Schema.Boolean,
  createdAt: Str,
  lastEditedAt: NullOr(Str),
  editor: NullOr(Struct({ login: Str })),
}
const Comments = Struct({ nodes: Schema.Array(NullOr(Struct(Wrote))) })
const Answered = Struct({
  __typename: Schema.Literals(['Issue', 'PullRequest']),
  title: Str,
  ...Wrote,
  comments: optionalKey(Comments),
  reviewThreads: optionalKey(Struct({ nodes: Schema.Array(NullOr(Struct({ comments: Comments }))) })),
})
const answered = Schema.decodeUnknownOption(Answered)
const isViewer = Schema.is(Struct({ login: Str }))

/** A text of the user's on GitHub that a command made or edited. It can be both, when it did one right after the other. */
export interface Written {
  readonly sent: Sent
  readonly isNew: boolean
  readonly isEdited: boolean
}

/** Those among what a command printed since `since`, as `Date.now()`. Most only read. */
export const findWritten = Effect.fnUntraced(function* (output: string, since: number) {
  const pages = pagesIn(output)
  if (pages.length === 0) return []
  const variables = Object.fromEntries(pages.map(({ url }, at) => [`p${at}`, url]))
  const ask = graphql(Schema.Record(Str, Schema.Unknown))
  const { viewer, ...answers } = yield* ask({ host: 'github.com' }, queryFor(pages), variables, { cwd: homedir() })
  const login = isViewer(viewer) ? viewer.login : null
  const isSince = (at: string | null) => at !== null && Date.parse(at) >= since - SLACK
  return pages.flatMap(({ on, parts }, at) => {
    const page = Option.getOrNull(answered(answers[`p${at}`]))
    if (!page) return []
    const comments = [page, ...(page.reviewThreads?.nodes ?? [])].flatMap((it) => it?.comments?.nodes ?? [])
    return [...parts].flatMap((part): ReadonlyArray<Written> => {
      const wrote = part === null ? page : comments.find((comment) => comment?.url.endsWith(`#${part}`))
      if (!wrote) return []
      const isNew = wrote.viewerDidAuthor && isSince(wrote.createdAt)
      const isEdited = login !== null && wrote.editor?.login === login && isSince(wrote.lastEditedAt)
      if (!isNew && !isEdited) return []
      const what = part !== null ? 'comment' : page.__typename === 'Issue' ? 'issue' : 'pull request'
      const title = part === null && { title: legible(page.title) }
      const text = legible(wrote.body.replaceAll('\r\n', '\n'))
      return [{ sent: { _tag: 'Sent', what, on, ...title, text, url: wrote.url }, isNew, isEdited }]
    })
  })
})

/** What the chat doesn't show yet: the next command can name the same text again. */
export const unseen = (items: ReadonlyArray<Item>, { isEdited, isNew, sent }: Written): Sent | null => {
  const before = items.flatMap(({ content }) => (content._tag === 'Sent' && content.url === sent.url ? [content] : []))
  const last = before.at(-1)
  if (!last && isNew) return sent
  return isEdited && (last?.text !== sent.text || last.title !== sent.title) ? { ...sent, how: 'edited' } : null
}
