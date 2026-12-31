import { useAtomValue } from '@effect/atom-react'
import type { ItemId, ItemStatus, ThreadId } from '../shared/domain.ts'
import { askedText, DONE, type Finding, findingsIn, placeOf, withoutInvented } from '../shared/findings.ts'
import { Icon } from './Icon.tsx'
import { InlineCode } from './InlineCode.tsx'
import { Prose } from './Prose.tsx'
import { openIn, stateOf, titleOf } from './reviewFindings.ts'
import { cardOf, decisionsAtom, saidAtom, useFindings } from './tour.ts'
import { nameOf } from './worktrees.ts'

export const BUTTON = 'shrink-0 rounded border border-line px-2 py-0.5 text-xs hover:bg-panel'

/** What a review found. Each finding is one line that leads to its place in the changes. */
export const FindingsCard = (props: {
  readonly threadId: ThreadId
  readonly itemId: ItemId
  readonly findings: ReadonlyArray<Finding>
}) => {
  const { itemId, threadId } = props
  const findings = withoutInvented(props.findings, useAtomValue(saidAtom(threadId)))
  const card = cardOf(threadId, itemId)
  const decisions = useAtomValue(decisionsAtom(card))
  const { fixAll, goThrough } = useFindings(threadId, card, findings)
  const [next, ...others] = openIn(findings, decisions)
  const isOne = others.length === 0
  return (
    <section aria-label="Findings" className="my-2 overflow-hidden rounded-lg border border-line">
      <div data-repeated className="flex min-h-9 flex-wrap items-center gap-2 px-3 py-1.5">
        <Icon name="review" className="text-muted" />
        <span className="flex-1">{titleOf(findings, decisions)}</span>
        {next !== undefined && (
          <span className="flex gap-2">
            <button type="button" className={BUTTON} onClick={() => goThrough(next)}>
              {isOne ? 'Go to it' : 'Go through them'}
            </button>
            <button type="button" className={BUTTON} onClick={() => void fixAll()}>
              {isOne ? 'Fix it' : 'Fix all'}
            </button>
          </span>
        )}
      </div>
      {findings.length > 0 && (
        <ul className="max-h-80 overflow-y-auto border-t border-line py-1">
          {findings.map((finding, at) => {
            const state = stateOf(findings, decisions, at)
            return (
              <li key={at}>
                <button
                  type="button"
                  title={[placeOf(finding), finding.asked && askedText(finding.asked), finding.summary, finding.failure]
                    .filter(Boolean)
                    .join('\n')}
                  className={`flex h-7 w-full items-center gap-2 px-3 text-left hover:bg-panel ${state === 'open' ? '' : 'text-muted'}`}
                  onClick={() => goThrough(at)}
                >
                  {finding.asked ? (
                    <span data-repeated className="shrink-0 text-xs text-muted">
                      {DONE[finding.asked.done]}
                    </span>
                  ) : (
                    <span
                      // `finding.ts` has no place for one whose quote was left out here.
                      data-repeated={props.findings[at]?.asked && ''}
                      className="max-w-1/2 shrink-0 truncate font-mono text-xs empty:hidden"
                    >
                      {placeOf({ ...finding, file: nameOf(finding.file) })}
                    </span>
                  )}
                  <span className="min-w-0 flex-1 truncate">
                    {finding.asked && (
                      <span data-repeated className="mr-1 inline-block max-w-1/2 truncate align-bottom">
                        “{finding.asked.words}”:
                      </span>
                    )}
                    <InlineCode text={finding.summary} />
                  </span>
                  {state !== 'open' && (
                    <span data-repeated className="shrink-0 text-xs text-muted">
                      {state}
                    </span>
                  )}
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}

/** What an agent said. The findings at its end become a card, which text of anybody else never does. */
export const AgentText = (props: {
  readonly threadId: ThreadId
  readonly itemId: ItemId
  readonly status: ItemStatus
  readonly text: string
}) => {
  const { itemId, status, text, threadId } = props
  const told = findingsIn(text, status === 'running')
  if (told === null) return <Prose keepsLines marksFigures text={text} />
  return (
    <>
      {told.before !== '' && <Prose keepsLines marksFigures text={told.before} />}
      {told.findings === null ? (
        <p data-repeated role="status" className="my-2 text-muted">
          Writing findings…
        </p>
      ) : (
        <FindingsCard threadId={threadId} itemId={itemId} findings={told.findings} />
      )}
      {told.after !== '' && <Prose keepsLines marksFigures text={told.after} />}
    </>
  )
}
