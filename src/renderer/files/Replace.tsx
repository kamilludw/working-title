import { useAtom, useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { useState } from 'react'
import type { Place } from '../../shared/domain.ts'
import { replacementFor } from '../../shared/replace.ts'
import type { LeftOut, Replaceable } from '../../shared/rpc/files.ts'
import { messageOf } from '../call.ts'
import { isFinishKey } from '../finishKey.ts'
import { Icon, IconButton } from '../Icon.tsx'
import { openFile, type Shown } from '../openFile.ts'
import { outcomeAtom, type PlannedFile, planAtom, replacementAtom, stepFor, useReplace } from './replacing.ts'
import { folderAtom, optionsAtom } from './state.ts'
import { nameOf, parentOf } from './tabs.ts'
import type { Buffers } from './useBuffers.ts'

const inFiles = (count: number, files: number, capped = false) =>
  `${count.toLocaleString('en')}${capped ? '+' : ''} in ${files} ${files === 1 ? 'file' : 'files'}`

/** Longer ones are cut: this is only to see what will happen. */
const shortened = (text: string) => (text.length > 200 ? `${text.slice(0, 200)}…` : text)

const shownIn = ({ after, before, old }: Replaceable): Shown => ({
  text: before + old + after,
  ranges: [[before.length, before.length + old.length]],
})

/** By what is around each match, so that it stays the same when an unsaved text changes elsewhere. */
const keysOf = ({ matches, path }: PlannedFile) => {
  const seen = new Map<string, number>()
  return matches.map(({ after, before, old }) => {
    const key = [path, before, old, after].join('\0')
    const nth = seen.get(key) ?? 0
    seen.set(key, nth + 1)
    return `${key}\0${nth}`
  })
}

const MatchRow = (props: {
  readonly match: Replaceable
  readonly replacement: string
  readonly included: boolean
  readonly onInclude: (included: boolean) => void
  readonly onOpen: () => void
}) => {
  const { included, match } = props
  const isReplaced = included && props.replacement !== ''
  return (
    <div className="flex h-6 items-center gap-2 pl-3 hover:bg-panel">
      <input
        type="checkbox"
        aria-label={`Replace in line ${match.line}`}
        className="size-3 shrink-0 accent-accent"
        checked={included}
        onChange={({ target }) => props.onInclude(target.checked)}
      />
      <button
        type="button"
        data-result
        className={`flex h-full min-w-0 flex-1 items-center gap-2 pr-3 text-left font-mono focus-visible:bg-line focus-visible:outline-none ${included ? '' : 'text-muted'}`}
        onClick={props.onOpen}
      >
        <span className="min-w-6 shrink-0 text-right text-muted">{match.line}</span>
        {/* What changes stays in sight: the text around it gives way first. */}
        <span className="flex min-w-0 flex-1">
          <span className="flex min-w-0 shrink-9999 justify-end overflow-hidden">
            <span className="shrink-0 whitespace-pre">{match.before}</span>
          </span>
          <del
            className={`shrink-0 truncate whitespace-pre rounded-xs bg-bad/15 ${isReplaced ? 'max-w-1/2' : 'max-w-full'} ${included ? '' : 'no-underline'}`}
          >
            {shortened(match.old)}
          </del>
          {isReplaced && (
            <ins className="min-w-0 truncate whitespace-pre rounded-xs bg-good/20 no-underline">
              {shortened(props.replacement)}
            </ins>
          )}
          <span className="min-w-0 flex-1 basis-0 truncate whitespace-pre">{match.after}</span>
        </span>
      </button>
    </div>
  )
}

/** What the search box finds, each with what will be there instead. */
export const Replace = ({ buffers, place }: { readonly place: Place; readonly buffers: Buffers }) => {
  const result = useAtomValue(planAtom(place))
  const { regex } = useAtomValue(optionsAtom)
  const [replacement, setReplacement] = useAtom(replacementAtom)
  const replace = useReplace(place, buffers)
  const [busy, setBusy] = useState(false)
  const plan = AsyncResult.isSuccess(result) ? result.value : null
  /** Of one search only: the next one may find others. */
  const [choice, setChoice] = useState<{ readonly of: unknown; readonly out: ReadonlySet<string> }>({
    of: null,
    out: new Set(),
  })
  const leftOut = choice.of === plan?.found ? choice.out : new Set<string>()
  const include = (keys: ReadonlyArray<string>, included: boolean) => {
    const out = new Set(leftOut)
    for (const key of keys)
      if (included) out.delete(key)
      else out.add(key)
    setChoice({ of: plan?.found, out })
  }

  const skipped = plan?.skipped ?? []
  const nothing = skipped.length > 0 ? 'Nothing to replace.' : 'Nothing found.'
  const files = (plan?.files ?? []).map((file) => ({ ...file, keys: keysOf(file) }))
  const all = files.reduce((sum, { matches }) => sum + matches.length, 0)
  const steps = files
    .map((file) => stepFor(file, replacement, regex, (index) => leftOut.has(file.keys[index] ?? '')))
    .filter(({ changes }) => changes.length > 0)
  const chosen = steps.reduce((sum, { changes }) => sum + changes.length, 0)
  const isReady = chosen > 0 && !busy && !result.waiting
  const run = async () => {
    if (!isReady) return
    setBusy(true)
    await replace(steps, 'replaced')
    setBusy(false)
  }
  return (
    <>
      <div className="flex shrink-0 items-center gap-1 px-2 pb-1.5">
        <input
          aria-label="Replace with"
          placeholder={regex ? 'Replace, $1 for a group' : 'Replace'}
          className="min-w-0 flex-1 rounded border border-line bg-panel px-2 py-1 text-[13px] outline-none focus:border-accent"
          value={replacement}
          onChange={({ target }) => setReplacement(target.value)}
          onKeyDown={(event) => {
            if (!isFinishKey(event)) return
            event.preventDefault()
            if (!event.repeat) void run()
          }}
        />
        <button
          type="button"
          title="Replace ⌘⏎"
          disabled={!isReady}
          className="shrink-0 rounded border border-line px-2 py-1 text-xs hover:bg-line disabled:opacity-40"
          onClick={() => void run()}
        >
          Replace {chosen > 0 ? chosen.toLocaleString('en') : ''}
        </button>
      </div>
      {AsyncResult.isFailure(result) && !result.waiting ? (
        <p role="alert" className="px-3 py-2 text-xs text-bad">
          {messageOf(result.cause)}
        </p>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto pb-2 text-xs" aria-busy={result.waiting}>
          <p role="status" className="px-3 py-1 text-muted">
            {plan === null ? 'Searching…' : all === 0 ? nothing : inFiles(all, files.length, plan.capped)}
          </p>
          <div className="px-3">
            <Refused refused={skipped} said="Can’t be changed" />
          </div>
          {files.map(({ keys, matches, path, source }) => {
            const out = keys.filter((key) => leftOut.has(key)).length
            return (
              <section
                key={path}
                aria-label={path}
                className="[contain-intrinsic-height:auto_72px] [content-visibility:auto]"
              >
                <h3 className="flex h-6 items-center gap-2 px-3 whitespace-nowrap" title={path}>
                  <input
                    type="checkbox"
                    aria-label={`Replace in ${nameOf(path)}`}
                    className="size-3 shrink-0 accent-accent"
                    checked={out < keys.length}
                    ref={(box) => {
                      if (box) box.indeterminate = out > 0 && out < keys.length
                    }}
                    onChange={() => include(keys, out > 0)}
                  />
                  <span className="truncate font-semibold">{nameOf(path)}</span>
                  {source._tag === 'Editor' && (
                    <span role="img" aria-label="Not saved" className="size-1.5 shrink-0 rounded-full bg-accent" />
                  )}
                  <span className="min-w-8 shrink-[99] truncate text-muted">{parentOf(path)}</span>
                </h3>
                {matches.map((match, index) => {
                  const key = keys[index] ?? ''
                  return (
                    <MatchRow
                      key={key}
                      match={match}
                      replacement={replacementFor(match, replacement, regex)}
                      included={!leftOut.has(key)}
                      onInclude={(included) => include([key], included)}
                      onOpen={() => openFile(place, path, match.line, shownIn(match))}
                    />
                  )
                })}
              </section>
            )
          })}
        </div>
      )}
    </>
  )
}

export const Refused = (props: { readonly refused: LeftOut; readonly said?: string }) => {
  const { refused, said = 'Left as they were' } = props
  const [first, ...others] = refused
  if (!first) return null
  return (
    <p role="alert" className="text-warn" title={refused.map(({ why }) => why).join('\n')}>
      {said}: {first.path}
      {others.length > 0 && ` and ${others.length} more`}
    </p>
  )
}

/** What was replaced, with one undo for all of it. */
export const ReplaceOutcome = ({ buffers, place }: { readonly place: Place; readonly buffers: Buffers }) => {
  const [outcome, setOutcome] = useAtom(outcomeAtom(useAtomValue(folderAtom(place))))
  const replace = useReplace(place, buffers)
  const [busy, setBusy] = useState(false)
  if (outcome === null) return null
  const { count, did, files, refused, undo } = outcome
  const takeBack = async () => {
    setBusy(true)
    await replace(undo, 'undid')
    setBusy(false)
  }
  return (
    <section
      aria-label="Replaced"
      className="mx-2 mb-1.5 flex shrink-0 items-start gap-1 rounded bg-panel py-0.5 pr-0.5 pl-2 text-xs"
    >
      <Icon name="check" className="mt-1.5 text-accent" />
      <div className="min-w-0 flex-1 py-1">
        <p role="status">
          {did === 'replaced' ? 'Replaced' : 'Put back'} {inFiles(count, files)}
        </p>
        <Refused refused={refused} />
      </div>
      {did === 'replaced' && undo.length > 0 && (
        <button type="button" disabled={busy} className="px-1.5 py-1 text-accent hover:underline" onClick={takeBack}>
          Undo
        </button>
      )}
      <IconButton icon="close" label="Dismiss" onClick={() => setOutcome(null)} />
    </section>
  )
}
