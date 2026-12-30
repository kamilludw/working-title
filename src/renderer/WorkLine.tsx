import { memo } from 'react'
import { lengthOf } from './finish.ts'
import type { Work } from './finishedWork.ts'
import { Icon } from './Icon.tsx'
import { summaryOf } from './rows.ts'

/** Finished work in one line, which opens it in place. */
export const WorkLine = memo(
  ({ onToggle, work }: { readonly work: Work; readonly onToggle: (work: Work) => void }) => (
    <button
      type="button"
      aria-expanded={work.isOpen}
      className="flex w-full items-center gap-2 text-left text-xs text-muted hover:text-text"
      onClick={() => onToggle(work)}
    >
      <Icon name="chevron" className={work.isOpen ? 'rotate-90' : ''} />
      {work.took !== null && `${lengthOf(work.took)} · `}
      {summaryOf(work.items)}
    </button>
  ),
  (before, now) =>
    before.work.isOpen === now.work.isOpen &&
    before.work.took === now.work.took &&
    before.work.items.length === now.work.items.length &&
    before.work.items.every((item, at) => item === now.work.items[at]),
)
