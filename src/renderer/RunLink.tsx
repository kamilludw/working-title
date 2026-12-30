import { useAtomSet } from '@effect/atom-react'
import { createContext, type ReactNode, useContext } from 'react'
import type { ThreadId } from '../shared/domain.ts'
import { legible } from '../shared/legible.ts'
import { offeredIn } from '../shared/lineCommand.ts'
import { commandInBoxAtom } from './ui.ts'

/** The chat whose agent wrote a reply. Null for any other text: what a stranger wrote offers no commands. */
export const ReplyContext = createContext<ThreadId | null>(null)

const Offered = (props: { readonly line: string; readonly threadId: ThreadId }) => {
  const put = useAtomSet(commandInBoxAtom)
  // What can't be seen mustn't run.
  const line = legible(props.line)
  return (
    <button
      type="button"
      title="Put it in the message box. Enter runs it"
      className="cursor-pointer text-left text-accent hover:underline"
      onClick={() => {
        put({ id: props.threadId, line, isOffered: true })
        document.querySelector<HTMLElement>('textarea[aria-label="Message"]')?.focus()
      }}
    >
      <code>! {line}</code>
    </button>
  )
}

/** `children`, or a command that an agent's reply offers. A click only puts it in the message box. */
export const RunLink = ({ children, text }: { readonly text: string; readonly children: ReactNode }) => {
  const threadId = useContext(ReplyContext)
  const line = threadId === null ? null : offeredIn(text)
  return threadId === null || line === null ? children : <Offered threadId={threadId} line={line} />
}
