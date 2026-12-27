/** The name that a branch gets when the user types this. */
export const tidyBranch = (input: string) =>
  input
    .trim()
    .replace(/\s+/g, '-')
    .replace(/^origin\//, '')
