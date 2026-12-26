import { RegistryContext, useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { useContext, useState } from 'react'
import { quoted } from '../shared/asks.ts'
import type { Thread, ThreadId } from '../shared/domain.ts'
import { workspaceAtom } from './backend.ts'
import { best } from './fuzzy.ts'
import { IconButton } from './Icon.tsx'
import { Palette } from './Palette.tsx'
import { ProviderIcon } from './ProviderIcon.tsx'
import { addToDraft } from './review.ts'
import { comparedAtom } from './startAtoms.ts'
import { draftAtom, openedAtom } from './ui.ts'

const Chats = (props: { readonly from: ThreadId; readonly text: string; readonly onClose: () => void }) => {
  const workspace = useAtomValue(workspaceAtom)
  const registry = useContext(RegistryContext)
  if (!AsyncResult.isSuccess(workspace)) return null
  const { projects, threads } = workspace.value
  const here = threads.find(({ id }) => id === props.from)
  const isBeside = ({ projectId, worktree }: Thread) =>
    projectId === here?.projectId && worktree?.path === here.worktree?.path
  const pass = (id: ThreadId) => {
    const said = `From the chat “${here?.title}”:\n${quoted(props.text)}`
    registry.update(draftAtom(id), (draft) => addToDraft(draft, said))
    // A comparison has no message box.
    registry.update(comparedAtom, (compared) => (compared === id ? null : compared))
    registry.set(openedAtom, id)
  }
  const choices = threads
    .filter(({ archived, id }) => !archived && id !== props.from)
    // Those of the same folder first: it is mostly about that.
    .toSorted((a, b) => Number(isBeside(b)) - Number(isBeside(a)))
    .map(({ id, projectId, provider, title }) => ({
      id,
      title,
      detail: projects.find((project) => project.id === projectId)?.name,
      icon: <ProviderIcon provider={provider} />,
      run: () => pass(id),
    }))
  return (
    <Palette
      label="Pass on to"
      placeholder="Pass on to a chat"
      choicesFor={(query) => best(choices, query, ({ detail = '', title }) => `${title} ${detail}`, 50)}
      onClose={props.onClose}
    />
  )
}

/** Puts what an agent said in the message box of another chat. */
export const PassOn = (props: { readonly from: ThreadId; readonly text: string }) => {
  const [choosing, setChoosing] = useState(false)
  return (
    <>
      <IconButton icon="arrowRight" label="Pass on to another chat" onClick={() => setChoosing(true)} />
      {/* Only then, or every message of a long chat would follow what all chats do. */}
      {choosing && <Chats {...props} onClose={() => setChoosing(false)} />}
    </>
  )
}
