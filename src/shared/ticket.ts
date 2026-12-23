/** The key of the ticket that a branch is for, as in `feature.ADPLAT-1234.fix-x`. */
export const ticketIn = (branch: string) =>
  /(?<![A-Za-z0-9])[A-Z][A-Z0-9]+-\d+(?![A-Za-z0-9])/.exec(branch)?.[0] ?? null
