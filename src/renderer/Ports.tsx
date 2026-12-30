import { useAtomValue } from '@effect/atom-react'
import { Effect, Stream } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import type { ProjectId } from '../shared/domain.ts'
import { PORTS } from '../shared/ports.ts'
import type { WorktreePorts } from '../shared/rpc/worktrees.ts'
import { Backend } from './backend.ts'
import { useCall } from './call.ts'
import { holds } from './projectRows.ts'
import { Switch } from './Switch.tsx'

const watchedAtom = Backend.runtime
  .atom(Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchPorts', undefined)))))
  .pipe(Atom.keepAlive)
const NONE: WorktreePorts = { projects: [], ports: {} }
const portsAtom = Atom.make((get) => AsyncResult.getOrElse(get(watchedAtom), () => NONE))
const NO_PORTS: WorktreePorts['ports'] = {}

/** The first port of each worktree, by folder. Empty for a project that doesn't give them any. */
export const usePorts = (projectId: ProjectId) => {
  const { ports, projects } = useAtomValue(portsAtom)
  return projects.includes(projectId) ? ports : NO_PORTS
}

export const useHasPorts = (projectId: ProjectId) =>
  holds(useAtomValue(watchedAtom), ({ projects }) => projects.includes(projectId))
export const PortsSwitch = ({ projectId }: { readonly projectId: ProjectId }) => {
  const { projects } = useAtomValue(portsAtom)
  const call = useCall()
  return (
    <div className="flex">
      <Switch
        label={`${PORTS.each} for each worktree, between ${PORTS.first} and ${PORTS.last}`}
        title="PORT and HEARTHSIDE_PORT have the first one, in terminals, commands and chats. The project’s own folder keeps its defaults"
        checked={projects.includes(projectId)}
        disabled={false}
        onChange={(on) => void call((client) => client('SetPorts', { projectId, on }))}
      />
    </div>
  )
}
