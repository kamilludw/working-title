import { useAtom } from '@effect/atom-react'
import { Fragment, useId, useState } from 'react'
import type { Place } from '../shared/domain.ts'
import type { LostTests, Proposal } from '../shared/pullRequest.ts'
import { useCall } from './call.ts'
import { DraftButton, DraftFailure, useDraft } from './DraftButton.tsx'
import { pullRequestDraftAtom } from './drafts.ts'
import { onFinishKey } from './finishKey.ts'
import { openFile } from './openFile.ts'
import { creatingAtom, type Edits, editsAtom, NO_EDITS, startAsDraftAtom } from './pullRequestAtoms.ts'
import { Switch } from './Switch.tsx'

const FIELD = 'w-full rounded-lg border border-line bg-panel px-3 py-2 disabled:text-muted'

const SHOWN = 3
const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1)
const more = (all: ReadonlyArray<unknown>) => (all.length > SHOWN ? ` and ${all.length - SHOWN} more` : '')

/** Which tests the branch deletes or skips. It holds nothing up. */
const LostTestsLine = (props: { readonly place: Place; readonly lost: LostTests }) => {
  const { deleted, skipped } = props.lost
  if (deleted.length + skipped.length === 0) return null
  const title = [...deleted, ...skipped.map(({ line, path }) => `${path}:${line}`)].join('\n')
  return (
    <p title={title} className="text-xs text-muted wrap-anywhere">
      {deleted.length > 0 && `Deletes ${deleted.slice(0, SHOWN).map(nameOf).join(', ')}${more(deleted)}. `}
      {skipped.length > 0 && (
        <>
          {skipped.length === 1 ? 'Skips a test: ' : 'Skips tests: '}
          {skipped.slice(0, SHOWN).map(({ line, path }, at) => (
            <Fragment key={`${path}:${line}`}>
              {at > 0 && ', '}
              <button type="button" className="hover:underline" onClick={() => openFile(props.place, path, line)}>
                {nameOf(path)}:{line}
              </button>
            </Fragment>
          ))}
          {more(skipped)}
        </>
      )}
    </p>
  )
}

export const NewPullRequest = (props: {
  readonly place: Place
  readonly proposal: Proposal
  readonly refreshing: boolean
  readonly onCreated: () => void
}) => {
  const { place, proposal } = props
  const { bases, branch, hasCommits, pushed, uncommitted } = proposal
  const call = useCall()
  const [edits, setEdits] = useAtom(editsAtom({ place, branch }))
  const [draft, setDraft] = useAtom(startAsDraftAtom(place.projectId))
  const [creating, setCreating] = useAtom(creatingAtom(place))
  /** What was just made, until GitHub's answer has it. */
  const [made, setMade] = useState<Required<Edits> | null>(null)
  const isMade = made !== null && props.refreshing
  const { dismiss, drafted, failure, stop, write, writing } = useDraft(pullRequestDraftAtom({ place, branch }))
  const busy = creating || isMade || writing
  const list = useId()
  const { base, body, title } = isMade ? made : { ...proposal, ...edits }
  // For another base, only GitHub knows.
  const isEmpty = !hasCommits && base === proposal.base
  const blocked = busy || isEmpty || title.trim() === '' || base.trim() === ''
  const create = async () => {
    if (blocked) return
    setCreating(true)
    const created = await call((client) => client('CreatePullRequest', { place, branch, base, title, body, draft }))
    setCreating(false)
    if (created) {
      setMade({ base, body, title })
      setEdits(NO_EDITS)
    }
    props.onCreated()
  }
  return (
    <form
      aria-label="New pull request"
      className="space-y-3 px-5 py-4"
      // Enter in a field must not publish anything.
      onSubmit={(event) => event.preventDefault()}
      onKeyDown={onFinishKey(() => void create())}
    >
      <div className="flex min-w-0 items-center gap-2 text-xs text-muted">
        <input
          aria-label="Into"
          list={list}
          disabled={busy}
          spellCheck={false}
          className="field-sizing-content max-w-[45%] min-w-16 rounded border border-line bg-panel px-2 py-1 font-mono text-text"
          value={base}
          onChange={({ target }) => setEdits({ ...edits, base: target.value })}
        />
        <datalist id={list}>
          {bases.map((name) => (
            <option key={name} value={name} />
          ))}
        </datalist>
        <span aria-hidden>←</span>
        <span className="flex-1 truncate font-mono">{branch}</span>
        <DraftButton
          command="Write pull request"
          writing={writing}
          disabled={busy || isEmpty || base.trim() === ''}
          onWrite={() => write(base)}
          onStop={stop}
          onBack={
            drafted?.written === edits && (drafted.before.title || drafted.before.body)
              ? () => setEdits(drafted.before)
              : null
          }
        />
      </div>
      <DraftFailure failure={failure} onDismiss={dismiss} />
      <input
        aria-label="Title"
        placeholder="Title"
        disabled={busy}
        className={`${FIELD} font-semibold`}
        value={title}
        onChange={({ target }) => setEdits({ ...edits, title: target.value })}
      />
      <textarea
        aria-label="Description"
        placeholder="Description"
        disabled={busy}
        className={`${FIELD} field-sizing-content max-h-[50vh] min-h-32 resize-none`}
        value={body}
        onChange={({ target }) => setEdits({ ...edits, body: target.value })}
      />
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted">
        <Switch label="Draft" checked={draft} disabled={busy} onChange={setDraft} />
        <span className="flex-1">
          {isEmpty
            ? `Nothing is committed yet that ${base} lacks.`
            : uncommitted > 0 && `Without ${uncommitted} uncommitted ${uncommitted === 1 ? 'file' : 'files'}.`}
        </span>
        <button
          type="button"
          onClick={create}
          disabled={blocked}
          title="⌘⏎"
          className="rounded-lg bg-accent px-4 py-1.5 text-sm text-bg disabled:opacity-40"
        >
          {busy && !writing ? 'Creating…' : pushed ? 'Create' : 'Push and create'}
        </button>
      </div>
      {base === proposal.base && <LostTestsLine place={place} lost={proposal.lostTests} />}
    </form>
  )
}
