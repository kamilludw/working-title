import { useAtomRefresh, useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { useState } from 'react'
import { healthAtom } from './backend.ts'
import { messageOf } from './call.ts'
import { healthRows, reportOf } from './healthReport.ts'

const BUTTON = 'rounded border border-line px-2 py-0.5 hover:bg-panel disabled:opacity-50'

export const HealthPage = () => {
  const health = useAtomValue(healthAtom)
  const refresh = useAtomRefresh(healthAtom)
  const [copied, setCopied] = useState<string | null>(null)
  if (AsyncResult.isFailure(health)) return <p className="text-bad">{messageOf(health.cause)}</p>
  if (!AsyncResult.isSuccess(health)) return <p className="text-muted">Checking…</p>
  const report = reportOf(health.value)
  return (
    <>
      <p className="pb-3 text-muted">
        Whether everything that the app needs is there, and what to do if not. The report is for when you ask somebody
        for help.
      </p>
      <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-1.5">
        {healthRows(health.value).map(({ advice, name, value }) => (
          <div key={name} className="contents">
            <dt className="text-muted">{name}</dt>
            <dd className="min-w-0 wrap-anywhere">
              {value}
              {advice !== null && <span className="block text-warn">{advice}</span>}
            </dd>
          </div>
        ))}
      </dl>
      <div className="flex gap-2 pt-5">
        <button
          type="button"
          title="Without names, addresses or your home folder"
          className={BUTTON}
          onClick={() => void window.bridge.copy(report).then(() => setCopied(report))}
        >
          {copied === report ? 'Copied' : 'Copy report'}
        </button>
        <button type="button" disabled={health.waiting} className={BUTTON} onClick={refresh}>
          Check again
        </button>
        <button type="button" className={BUTTON} onClick={() => window.bridge.showLog()}>
          Show log in Finder
        </button>
      </div>
    </>
  )
}
