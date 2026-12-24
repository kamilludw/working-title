export type GitQuestion =
  /** An agent works in the folder whose files or branch are about to change. */
  | { readonly _tag: 'Working' }
  /** `alone` of the `unmerged` commits are nowhere else. */
  | { readonly _tag: 'DeleteBranch'; readonly name: string; readonly unmerged: number; readonly alone: number }
  /** `commits` are the subjects of what goes, and `unlisted` how many more there are. */
  | {
      readonly _tag: 'ForcePush'
      readonly from: string
      readonly commits: ReadonlyArray<string>
      readonly unlisted: number
    }
  | { readonly _tag: 'Reset'; readonly branch: string; readonly pushed: number }

const MAX_SHOWN = 12
const commits = (count: number) => `${count} commit${count === 1 ? '' : 's'}`

export const wordsFor = (
  question: GitQuestion,
): { readonly message: string; readonly detail: string; readonly button: string } => {
  switch (question._tag) {
    case 'Working':
      return {
        message: 'An agent is working in this folder.',
        detail: 'It may lose track when the branch or its files change now.',
        button: 'Go On',
      }
    case 'DeleteBranch': {
      const { alone, name, unmerged } = question
      const where =
        alone === 0
          ? 'Another branch or the server has them.'
          : `Nothing else has ${alone === unmerged ? 'them' : commits(alone)}.`
      return {
        message: `Delete the branch “${name}”?`,
        detail: `${commits(unmerged)} ${unmerged === 1 ? 'is' : 'are'} not merged. ${where}`,
        button: 'Delete',
      }
    }
    case 'ForcePush': {
      const shown = question.commits.slice(0, MAX_SHOWN)
      const more = question.commits.length - shown.length + question.unlisted
      return {
        message: `Replace ${commits(question.commits.length + question.unlisted)} on ${question.from}?`,
        detail: [
          'These are on the server and not here:',
          [...shown.map((subject) => `• ${subject}`), ...(more > 0 ? [`and ${more} more`] : [])].join('\n'),
        ].join('\n\n'),
        button: 'Force Push',
      }
    }
    case 'Reset':
      return {
        message: `Take ${commits(question.pushed)} off ${question.branch} that ${question.pushed === 1 ? 'is' : 'are'} pushed?`,
        detail: 'The changes stay here, staged. Pushing the branch again needs force.',
        button: 'Reset',
      }
  }
}
