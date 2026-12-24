import type { ReactNode } from 'react'

/** Says what a setting does, below it. */
export const About = ({ children }: { readonly children: ReactNode }) => (
  <p className="max-w-prose pt-0.5 text-xs whitespace-normal text-muted">{children}</p>
)
