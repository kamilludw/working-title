import type { Thread } from '../shared/domain.ts'
import { saved } from './saved.ts'

/** Chats that the user deleted, while they can still come back. Nothing else shows them. */
export const leavingAtom = saved<ReadonlyArray<Pick<Thread, 'id' | 'title' | 'archived'>>>('leaving', [])
