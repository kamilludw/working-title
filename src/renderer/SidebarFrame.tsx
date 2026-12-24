import type { ComponentProps } from 'react'
import { walkRows } from './arrows.ts'

/** Arrow keys go through its rows, which are marked with `data-row`. */
export const SidebarFrame = ({ children, ...nav }: Omit<ComponentProps<'nav'>, 'className' | 'onKeyDown'>) => (
  <nav
    data-area
    // As wide as its longest name needs.
    className="flex w-max min-w-45 max-w-[40vw] shrink-0 flex-col border-r border-line bg-panel"
    onKeyDown={walkRows}
    {...nav}
  >
    <div className="drag h-11 shrink-0" />
    {children}
  </nav>
)
