import { basename, dirname } from 'node:path'
import { Effect } from 'effect'
import type { ItemContent, ProjectId } from '../../shared/domain.ts'
import { UNOPENED_DAYS } from '../../shared/memoryIndex.ts'
import { Store } from '../Store.ts'
import { listMemory } from './sharedDocs.ts'

const DAY = 24 * 60 * 60_000

/** What an agent did, without what came of it: that a search printed a note's name opened nothing. */
const didIn = (content: ItemContent) => {
  switch (content._tag) {
    case 'Command':
      return content.command
    case 'Tool':
      return content.name
    case 'FileChange':
      return content.changes.map(({ path }) => path).join('\n')
    case 'Subagent':
      return content.steps.join('\n')
    default:
      return ''
  }
}

/** Every note of a folder at once. */
const ALL = /[\s/"']\*(?:\.md)?(?=$|[\s"';|)])/
const names = (did: string, file: string) =>
  ALL.test(did) || new RegExp(`(?<![\\p{L}\\p{N}_.-])${RegExp.escape(file)}(?![\\p{L}\\p{N}_-])`, 'u').test(did)

/**
 * The notes that no chat has opened for a month. `dirs` are the names of the memory's folder, the real one first. Looks
 * in the chats of all projects, as others of the same repo share the memory.
 */
export const listUnopened = Effect.fn('listUnopened')(function* (
  projectId: ProjectId,
  dirs: readonly [string, ...ReadonlyArray<string>],
  now: number,
) {
  const store = yield* Store
  const from = now - UNOPENED_DAYS * DAY
  const { notes } = yield* listMemory(dirs[0])
  let left = notes.filter(({ changedAt }) => changedAt < from).map(({ file }) => file)
  if (left.length === 0 || !(yield* store.hasChatBefore(projectId, from))) return []
  // Commands often write the home folder as `~`.
  const folders = dirs.map((dir) => `${basename(dirname(dir))}/${basename(dir)}`)
  // A day at a time, so that nothing else has to wait for all of them.
  for (let day = 0; day < UNOPENED_DAYS && left.length > 0; day++) {
    const start = from + day * DAY
    const found = yield* store.contentsNaming(folders, start, day === UNOPENED_DAYS - 1 ? Infinity : start + DAY)
    const did = found.map(didIn).filter((text) => folders.some((folder) => text.includes(folder)))
    left = left.filter((file) => !did.some((text) => names(text, file)))
    yield* Effect.sleep(0)
  }
  return left
})
