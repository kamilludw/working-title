import { useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import type { ProjectId } from '../../shared/domain.ts'
import { preferencesAtom } from '../backend.ts'
import { useCall } from '../call.ts'
import { Switch } from '../Switch.tsx'

export const AgentsSwitch = ({ projectId }: { readonly projectId: ProjectId }) => {
  const preferences = useAtomValue(preferencesAtom)
  const call = useCall()
  const without = AsyncResult.isSuccess(preferences) ? preferences.value.preview.withoutAgents : []
  const others = without.filter((id) => id !== projectId)
  return (
    <Switch
      label="Agents can use the preview"
      checked={!without.includes(projectId)}
      disabled={!AsyncResult.isSuccess(preferences)}
      onChange={(can) =>
        void call((client) =>
          client('SetPreferences', { changes: { preview: { withoutAgents: can ? others : [...others, projectId] } } }),
        )
      }
    />
  )
}
