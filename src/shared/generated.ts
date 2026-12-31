import type { ChangedFile } from './rpc/git.ts'

const LOCKFILES =
  /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|bun\.lockb?|[^/]+\.lock|[^/]+\.lock\.hcl|go\.sum|Package\.resolved)$/i
const GENERATED =
  /(^|\/)(dist|build|out|vendor|node_modules|__snapshots__|__generated__|generated)\/|\.(min\.(js|css)|map|snap|pb\.go)$|\.(generated|gen)\.\w+$|_pb2\.py$/i
export const isLockfile = (path: string) => LOCKFILES.test(path)
/** Whether nobody wrote it, by its name and folder. A lockfile counts too. */
export const isGenerated = (path: string) => LOCKFILES.test(path) || GENERATED.test(path)

/** Whether it stands below the files that people write. One with conflicts needs the user. */
export const isLast = ({ path, status }: Pick<ChangedFile, 'path' | 'status'>) =>
  status !== 'conflicted' && isGenerated(path)
/** The order of a list of changes, from files that go by path. */
export const inOrder = (files: ReadonlyArray<ChangedFile>): ReadonlyArray<ChangedFile> => [
  ...files.filter((file) => !isLast(file)),
  ...files.filter(isLast),
]
